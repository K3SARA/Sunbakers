/**
 * Local test database (SQLite) for trying the app on this computer.
 *
 *   npm run db:local         create prisma/local-test.db and fill it with sample data (only if empty)
 *   npm run db:local:reset   delete it and start again with fresh sample data
 *   npm run dev:local        run the server + web app against it (http://localhost:5173)
 *
 * It never touches the Railway Postgres database or the desktop app's own database.
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const DB_FILE = path.join(ROOT, 'prisma', 'local-test.db');
// Relative to prisma/schema.prisma, the same value the dev:local script uses.
const DB_URL = 'file:./local-test.db';

const env = { ...process.env, DATABASE_URL: DB_URL };
delete env.POSTGRES_URL;
delete env.PG_URL;

const run = (cmd) => execSync(cmd, { cwd: ROOT, env, stdio: 'inherit' });

if (process.argv.includes('--reset')) {
  for (const f of [DB_FILE, DB_FILE + '-journal']) {
    if (fs.existsSync(f)) fs.rmSync(f);
  }
  console.log('[Local DB] Old local test database removed.');
}

// 1. Make sure the schema says sqlite, and the Prisma client matches it.
const schemaPath = path.join(ROOT, 'prisma', 'schema.prisma');
const before = fs.readFileSync(schemaPath, 'utf8');
run('node scripts/prepare-prisma.js');
const after = fs.readFileSync(schemaPath, 'utf8');
if (before !== after) run('npx prisma generate');

// 2. Create or update the tables.
run('npx prisma db push --skip-generate --accept-data-loss');

// 3. Fill it with sample data.
process.env.DATABASE_URL = DB_URL;
const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const ymd = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
};

async function seed() {
  if ((await prisma.product.count()) > 0) {
    console.log('[Local DB] Sample data already there. Use "npm run db:local:reset" to start fresh.');
    return;
  }

  const routes = {
    kandy: await prisma.route.create({ data: { code: 'R-01', name: 'Kandy Town', description: 'Kandy town shops' } }),
    matale: await prisma.route.create({ data: { code: 'R-02', name: 'Matale', description: 'Matale and Ukuwela' } })
  };

  const lorry1 = await prisma.lorry.create({
    data: { vehicleNumber: 'TEST-LB-1001', driverName: 'Sunil Perera', driverPhone: '0771000001', routeId: routes.kandy.id }
  });
  const lorry2 = await prisma.lorry.create({
    data: { vehicleNumber: 'TEST-LB-2002', driverName: 'Nimal Silva', driverPhone: '0771000002', routeId: routes.matale.id }
  });

  if (!(await prisma.user.findUnique({ where: { username: 'admin' } }))) {
    await prisma.user.create({ data: { username: 'admin', password: 'admin123', fullName: 'Administrator', role: 'ADMIN' } });
  }
  const rep1 = await prisma.user.create({
    data: { username: 'rep1', password: 'rep123', fullName: 'Kasun Perera', role: 'REP', phone: '0772000001',
      lorryId: lorry1.id, monthlyTarget: 500000, dailyTarget: 20000, targetNewClients: 5 }
  });
  const rep2 = await prisma.user.create({
    data: { username: 'rep2', password: 'rep123', fullName: 'Ruwan Bandara', role: 'REP', phone: '0772000002',
      lorryId: lorry2.id, monthlyTarget: 400000, dailyTarget: 16000, targetNewClients: 3 }
  });

  await prisma.employee.createMany({
    data: [
      { employeeNumber: 'EMP-001', fullName: 'Kasun Perera', phone: '0772000001', designation: 'Sales Rep',
        basicSalary: 45000, commissionRate: 1, userId: rep1.id, lorryId: lorry1.id },
      { employeeNumber: 'EMP-002', fullName: 'Ruwan Bandara', phone: '0772000002', designation: 'Sales Rep',
        basicSalary: 42000, commissionRate: 1, userId: rep2.id, lorryId: lorry2.id },
      { employeeNumber: 'EMP-003', fullName: 'Sunil Perera', phone: '0771000001', designation: 'Lorry Driver',
        basicSalary: 38000, lorryId: lorry1.id },
      { employeeNumber: 'EMP-004', fullName: 'Chamari Fernando', phone: '0773000004', designation: 'Office Assistant',
        department: 'ADMIN', basicSalary: 35000 }
    ]
  });

  const supplier = await prisma.supplier.create({
    data: { code: 'SUP-001', name: 'Test Flour Mills (Pvt) Ltd', contactPerson: 'Rohan', phone: '0112000001', city: 'Colombo' }
  });

  const productData = [
    // sku, name, category, unit, price, cost, stock, free stock, buy, get, raw
    ['TST-BRD-01', 'Sandwich Bread 450g', 'Bread', 'Unit', 160, 120, 300, 30, 10, 1, false],
    ['TST-BUN-01', 'Tea Bun Pack (5)', 'Buns', 'Pack', 250, 180, 200, 20, 10, 1, false],
    ['TST-CAK-01', 'Chocolate Cake Box', 'Cakes', 'Box', 950, 700, 60, 0, 0, 0, false],
    ['TST-RSK-01', 'Rusk Packet', 'Biscuits', 'Pack', 300, 210, 150, 0, 0, 0, false],
    ['TST-BUT-01', 'Butter Cake (loose)', 'Cakes', 'Kg', 1400, 1000, 80, 0, 0, 0, false],
    ['TST-COO-01', 'Mixed Cookies (loose)', 'Biscuits', 'Kg', 1800, 1300, 50, 0, 0, 0, false],
    ['TST-MLK-01', 'Fresh Milk', 'Dairy', 'Litre', 480, 380, 100, 0, 0, 0, false],
    ['TST-CRM-01', 'Whipping Cream', 'Dairy', 'Litre', 1650, 1300, 40, 0, 0, 0, false],
    ['TST-RAW-FLR', 'Wheat Flour', 'Raw Material', 'Kg', 0, 210, 500, 0, 0, 0, true],
    ['TST-RAW-SGR', 'Sugar', 'Raw Material', 'g', 0, 0.3, 200000, 0, 0, 0, true]
  ];
  const products = [];
  for (const [sku, name, category, unit, unitPrice, costPrice, currentStock, freeStock, freeRatioBuy, freeRatioGet, isRawMaterial] of productData) {
    const p = await prisma.product.create({
      data: { sku, name, category, unit, unitPrice, costPrice, currentStock, freeStock, freeRatioBuy, freeRatioGet,
        isRawMaterial, supplierId: supplier.id, minStockAlert: 10 }
    });
    await prisma.stockMovement.create({
      data: { productId: p.id, type: 'INBOUND', quantity: currentStock, referenceId: 'LOCAL-TEST', notes: 'Local test opening stock' }
    });
    if (freeStock > 0) {
      await prisma.stockMovement.create({
        data: { productId: p.id, type: 'INBOUND', quantity: freeStock, isFreeIssue: true, referenceId: 'LOCAL-TEST', notes: 'Local test opening free stock' }
      });
    }
    products.push(p);
  }

  const customerData = [
    ['CUST-001', 'Janahitha Stores', '0812000001', 'Peradeniya Rd, Kandy', 'Kandy', routes.kandy.id],
    ['CUST-002', 'Lakmini Super Centre', '0812000002', 'Kandy Town', 'Kandy', routes.kandy.id],
    ['CUST-003', 'Sri Lanka Bakery Mart', '0812000003', 'Katugastota', 'Kandy', routes.kandy.id],
    ['CUST-004', 'Hill View Grocery', '0812000004', 'Tennekumbura', 'Kandy', routes.kandy.id],
    ['CUST-005', 'Matale Food City', '0662000005', 'Main St, Matale', 'Matale', routes.matale.id],
    ['CUST-006', 'Ukuwela Trade Centre', '0662000006', 'Ukuwela', 'Matale', routes.matale.id],
    ['CUST-007', 'Sunrise Mini Mart', '0662000007', 'Aluvihare', 'Matale', routes.matale.id]
  ];
  for (const [code, name, phone, deliveryAddress, city, routeId] of customerData) {
    await prisma.customer.create({ data: { code, name, phone, deliveryAddress, city, routeId, maxCreditInvoices: 2 } });
  }

  // Morning loading for rep1's lorry, the same way the app does it, so rep1 can bill straight away.
  const loadQty = {
    'TST-BRD-01': [60, 6], 'TST-BUN-01': [40, 4], 'TST-CAK-01': [10, 0], 'TST-RSK-01': [20, 0],
    'TST-BUT-01': [12.5, 0], 'TST-COO-01': [8.75, 0], 'TST-MLK-01': [20, 0], 'TST-CRM-01': [5.5, 0]
  };
  const loadingNumber = `LOAD-${ymd(new Date())}-T01`;
  const loading = await prisma.lorryLoading.create({
    data: { loadingNumber, lorryId: lorry1.id, routeId: lorry1.routeId, status: 'LOADED', notes: 'Local test morning loading' }
  });
  let total = 0;
  for (const p of products) {
    const q = loadQty[p.sku];
    if (!q) continue;
    const [qty, free] = q;
    total += qty + free;
    await prisma.product.update({ where: { id: p.id }, data: { currentStock: { decrement: qty }, freeStock: { decrement: free } } });
    await prisma.stockMovement.create({
      data: { productId: p.id, type: 'LORRY_LOAD', quantity: -qty, referenceId: loadingNumber, notes: `Loaded into Lorry ${lorry1.vehicleNumber}` }
    });
    if (free > 0) {
      await prisma.stockMovement.create({
        data: { productId: p.id, type: 'LORRY_LOAD', quantity: -free, isFreeIssue: true, referenceId: loadingNumber, notes: `Free issue loaded into Lorry ${lorry1.vehicleNumber}` }
      });
    }
    await prisma.lorryStock.create({ data: { lorryId: lorry1.id, productId: p.id, quantity: qty, freeQuantity: free } });
    await prisma.lorryLoadingItem.create({ data: { loadingId: loading.id, productId: p.id, loadedQty: qty, loadedFreeQty: free } });
  }
  await prisma.lorryLoading.update({ where: { id: loading.id }, data: { totalLoadedItems: total } });

  console.log('[Local DB] Sample data added.');
}

seed()
  .then(() => {
    console.log('');
    console.log('[Local DB] Ready: prisma/local-test.db');
    console.log('  Logins:  admin / admin123   (office)');
    console.log('           rep1 / rep123      (rep app, lorry TEST-LB-1001 already loaded, route Kandy Town)');
    console.log('           rep2 / rep123      (rep app, lorry TEST-LB-2002 not loaded yet, route Matale)');
    console.log('  Start:   npm run dev:local   then open http://localhost:5173');
  })
  .catch((e) => {
    console.error('[Local DB] Failed:', e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
