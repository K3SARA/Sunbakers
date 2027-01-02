import express from 'express';
import type { Request, Response } from 'express';
import cors from 'cors';
import * as path from 'path';
import * as fs from 'fs';
import { prisma } from './prisma';
import { registerAssistantRoutes } from './assistant';

// The business runs on Sri Lanka time. Hosted servers (Railway) run on UTC, which put "today",
// "this month" and day-by-day report rows 5h30m out. Pin the clock unless TZ is set explicitly.
if (!process.env.TZ) process.env.TZ = 'Asia/Colombo';

// YYYY-MM-DD of a moment in local (business) time. toISOString() gives the UTC date, which is the
// previous day between midnight and 05:30 and clashed with daily counters (e.g. receipt numbers).
// When the rep app actually made a bill/payment/expense. Offline items are sent later, and stamping
// them with the sync time put them on the wrong day and the wrong loading trip. Accept the device
// time if it is sane (not in the future, not older than 45 days); otherwise use the server time.
const clientMoment = (v: unknown): Date | undefined => {
  if (!v) return undefined;
  const d = new Date(String(v));
  const t = d.getTime();
  if (!Number.isFinite(t)) return undefined;
  const now = Date.now();
  if (t > now + 10 * 60 * 1000 || t < now - 45 * 86400000) return undefined;
  return d;
};

const localYmd = (d: Date) => {
  const x = new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

// Clamp a product's default discount % into 0-100
function clampDiscountPercent(value: unknown): number {
  const n = parseFloat(String(value ?? 0));
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

// Installed desktop copies keep an existing SQLite database that is never re-pushed,
// so add columns introduced after release here before any request is served.
// Case-insensitive "contains" for search boxes. PostgreSQL (Railway) is case-sensitive by
// default, so it needs mode: insensitive; SQLite (desktop) already ignores case for LIKE and
// rejects the mode option.
const isPostgresDb = () => /^postgres(ql)?:\/\//.test(process.env.DATABASE_URL || '');
const textMatch = (value: string): any =>
  isPostgresDb() ? { contains: value.trim(), mode: 'insensitive' } : { contains: value.trim() };

// ---- Decimal quantities: Kg and Litre items can be billed/moved as 1.5 (= 1 Kg 500 g); others stay whole ----
const QTY_EPS = 0.0005;
const roundQty = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;
const roundMoney = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const parseQty = (v: any): number => {
  const n = parseFloat(v);
  return Number.isFinite(n) && n > 0 ? roundQty(n) : 0;
};
// Kg and Litre items (any spelling: "Kg", "Kilo Grams", "Ltr.", "1L") can be billed in decimals. Keep in step with src/utils/weightUnits.ts.
const allowsDecimalQty = (unit?: string | null) =>
  ['kg', 'kgs', 'kilo', 'kilos', 'kilogram', 'kilograms', 'kilogramme', 'kilogrammes',
   'l', 'lt', 'lts', 'ltr', 'ltrs', 'litr', 'litre', 'litres', 'liter', 'liters'].includes((unit || '').toLowerCase().replace(/[^a-z]/g, ''));
// A bill sent again (offline sync retry) must not be saved twice. New apps send a hidden unique clientRef with
// each bill, because bill numbers now count up (ORD-20261216-7709-001) and two phones could pick the same number.
// Old apps only send their random bill number, which is then the duplicate check.
async function findAlreadySavedBill(clientRef: string | null, orderNumber: string | null) {
  const include = { customer: true, lorry: true, route: true, items: { include: { product: true } }, returns: { include: { product: true } } };
  if (clientRef) return prisma.order.findFirst({ where: { clientRef }, include });
  if (orderNumber) return prisma.order.findUnique({ where: { orderNumber }, include });
  return null;
}
// The wanted bill number, or if another bill already has it, the next free number in the same series (...-007 -> ...-008).
async function freeOrderNumber(db: any, wanted: string): Promise<string> {
  if (!(await db.order.findUnique({ where: { orderNumber: wanted }, select: { id: true } }))) return wanted;
  const m = wanted.match(/^(.*-)(\d+)$/);
  const prefix = m ? m[1] : wanted + '-';
  const width = m ? Math.max(3, m[2].length) : 3;
  const taken = await db.order.findMany({ where: { orderNumber: { startsWith: prefix } }, select: { orderNumber: true } });
  let max = 0;
  for (const o of taken) {
    const rest = o.orderNumber.slice(prefix.length);
    if (/^\d+$/.test(rest)) max = Math.max(max, parseInt(rest, 10));
  }
  return prefix + String(max + 1).padStart(width, '0');
}
const assertQtyAllowed = (product: { name: string; unit?: string | null }, ...qtys: number[]) => {
  if (allowsDecimalQty(product.unit)) return;
  if (qtys.some(q => !Number.isInteger(q))) {
    throw new Error(`"${product.name}" is counted in whole ${product.unit || 'units'}. Decimal quantities (like 1.5) are only for Kg and Litre items.`);
  }
};
// Quantity columns that can now hold decimals; adding/subtracting decimals leaves float noise (8.200000000001),
// so after each stock movement the touched tables are rounded back to 4 decimals.
const DECIMAL_QTY_COLUMNS: Array<[string, string[]]> = [
  ['LorryStock', ['quantity', 'freeQuantity']],
  ['LorryLoading', ['totalLoadedItems', 'totalSoldItems', 'totalFreeItems', 'totalReturnedItems']],
  ['LorryLoadingItem', ['loadedQty', 'loadedFreeQty', 'transferredOutQty', 'transferredOutFreeQty', 'transferredInQty', 'transferredInFreeQty', 'carriedInQty', 'carriedInFreeQty', 'carriedOutQty', 'carriedOutFreeQty', 'soldQty', 'freeQty', 'returnedQty', 'returnedFreeQty', 'discrepancyQty']],
  ['OrderItem', ['quantity', 'freeQuantity']],
  ['OrderReturn', ['quantity']],
  ['LorryTransferItem', ['quantity', 'freeQuantity']]
];
const NOISE_COLUMNS: Array<[string, string[]]> = [
  ['LorryStock', ['quantity', 'freeQuantity']],
  ['LorryLoading', ['totalLoadedItems', 'totalSoldItems', 'totalFreeItems', 'totalReturnedItems']],
  ['LorryLoadingItem', DECIMAL_QTY_COLUMNS[2][1]],
  ['Product', ['currentStock', 'freeStock', 'damageStock']]
];
async function roundQtyNoise(db: any) {
  const pg = isPostgresDb();
  for (const [table, cols] of NOISE_COLUMNS) {
    for (const col of cols) {
      const rounded = pg ? `ROUND("${col}"::numeric, 4)::double precision` : `ROUND("${col}", 4)`;
      await db.$executeRawUnsafe(`UPDATE "${table}" SET "${col}" = ${rounded} WHERE "${col}" <> ${rounded}`);
    }
  }
}

async function ensureSchemaUpgrades() {
  const isSqlite = (process.env.DATABASE_URL || '').startsWith('file:');
  // [table, column, SQLite type, PostgreSQL type]
  const columns: Array<[string, string, string, string]> = [
    ['Product', 'discountPercent', 'REAL NOT NULL DEFAULT 0', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
    ['Product', 'isFilling', 'BOOLEAN NOT NULL DEFAULT false', 'BOOLEAN NOT NULL DEFAULT false'],
    ['Order', 'repId', 'TEXT', 'TEXT'],
    ['OrderReturn', 'attributedRepId', 'TEXT', 'TEXT'],
    ['Order', 'clientRef', 'TEXT', 'TEXT'],
    ['LorryLoadingItem', 'carriedInQty', 'REAL NOT NULL DEFAULT 0', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
    ['LorryLoadingItem', 'carriedInFreeQty', 'REAL NOT NULL DEFAULT 0', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
    ['LorryLoadingItem', 'carriedOutQty', 'REAL NOT NULL DEFAULT 0', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
    ['LorryLoadingItem', 'carriedOutFreeQty', 'REAL NOT NULL DEFAULT 0', 'DOUBLE PRECISION NOT NULL DEFAULT 0']
  ];
  const indexes: Array<[string, string, string]> = [
    ['Order_repId_idx', 'Order', 'repId'],
    ['OrderReturn_attributedRepId_idx', 'OrderReturn', 'attributedRepId'],
    ['Order_clientRef_idx', 'Order', 'clientRef']
  ];
  // Decimal stock columns (Float) need no change on SQLite: its integer columns also store decimals.
  // On PostgreSQL, turn any quantity column still typed integer into double precision.
  if (!isSqlite) {
    for (const [table, cols] of DECIMAL_QTY_COLUMNS) {
      for (const col of cols) {
        try {
          const info = await prisma.$queryRawUnsafe<Array<{ data_type: string }>>(
            `SELECT data_type FROM information_schema.columns WHERE table_name = $1 AND column_name = $2`, table, col
          );
          if (info[0] && info[0].data_type === 'integer') {
            await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" ALTER COLUMN "${col}" TYPE DOUBLE PRECISION`);
            console.log(`[Schema Upgrade] ${table}.${col} now holds decimals`);
          }
        } catch (err) {
          console.error(`[Schema Upgrade] ${table}.${col} decimal change failed:`, err);
        }
      }
    }
  }

  for (const [table, column, sqliteType, pgType] of columns) {
    try {
      if (isSqlite) {
        const cols = await prisma.$queryRawUnsafe<Array<{ name: string }>>(`PRAGMA table_info("${table}")`);
        if (cols.length > 0 && !cols.some(c => c.name === column)) {
          await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${sqliteType}`);
          console.log(`[Schema Upgrade] Added ${table}.${column}`);
        }
      } else {
        await prisma.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}" ${pgType}`);
      }
    } catch (err) {
      console.error(`[Schema Upgrade] ${table}.${column} check failed:`, err);
    }
  }
  // Settings table (Prisma db push makes it on Railway; the desktop database gets it here)
  try {
    await prisma.$executeRawUnsafe(isSqlite
      ? 'CREATE TABLE IF NOT EXISTS "AppSetting" ("key" TEXT NOT NULL PRIMARY KEY, "value" TEXT NOT NULL)'
      : 'CREATE TABLE IF NOT EXISTS "AppSetting" ("key" TEXT NOT NULL, "value" TEXT NOT NULL, CONSTRAINT "AppSetting_pkey" PRIMARY KEY ("key"))');
  } catch (err) {
    console.error('[Schema Upgrade] AppSetting table check failed:', err);
  }
  for (const [name, table, column] of indexes) {
    try {
      await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "${name}" ON "${table}"("${column}")`);
    } catch (err) {
      console.error(`[Schema Upgrade] index ${name} failed:`, err);
    }
  }
}

const app = express();
const PORT = process.env.PORT || 4812;
const HOST = process.env.HOST || '0.0.0.0';

app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Request logging in dev
app.use((req, _res, next) => {
  console.log(`[API] ${req.method} ${req.url}`);
  next();
});

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// System Settings Helper & Defaults
const SETTINGS_FILE = path.join(__dirname, '../settings.json');

const defaultSettings = {
  companyName: 'SunBakers Distributors',
  tagline: 'Fast Reliable Delivery',
  phone: '0717874286 / 0717914437',
  email: 'distribution@example.com',
  address: 'Andiramada, Hiriwadunna',
  registrationNumber: '',
  invoiceFooterNote: 'Goods received in fresh & satisfactory condition. Thank you for your business!',
  defaultCurrency: 'LKR',
  defaultCreditLimit: 50000,
  lowStockThreshold: 10
};

// Settings live in the database (AppSetting "system"). The old settings.json is only read once, to
// carry over values saved before this change: it is part of the app files, so it was replaced by the
// shipped copy on every update or redeploy, and saved company details came back as the old ones.
function readSettingsFile() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      return { ...defaultSettings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8')) };
    }
  } catch (err) {
    console.error('Error reading settings file:', err);
  }
  return { ...defaultSettings };
}

let settingsCache: typeof defaultSettings | null = null;

async function getSettings(): Promise<typeof defaultSettings> {
  if (settingsCache) return settingsCache;
  try {
    const row = await prisma.appSetting.findUnique({ where: { key: 'system' } });
    if (row) {
      settingsCache = { ...defaultSettings, ...JSON.parse(row.value) };
      return settingsCache!;
    }
    // First start after the upgrade: keep whatever the old settings file had
    const seeded = readSettingsFile();
    await prisma.appSetting.create({ data: { key: 'system', value: JSON.stringify(seeded) } });
    settingsCache = seeded;
    return seeded;
  } catch (err) {
    console.error('Error reading settings from the database:', err);
    return readSettingsFile();
  }
}

async function saveSettings(settings: any) {
  const value = JSON.stringify({ ...defaultSettings, ...settings });
  // Errors are passed on, so the Settings page says the save failed instead of pretending it worked
  await prisma.appSetting.upsert({ where: { key: 'system' }, update: { value }, create: { key: 'system', value } });
  settingsCache = JSON.parse(value);
}

// Auto-generate unique Employee sequence numbers (EMP-001, EMP-002...)
async function generateNextEmployeeNumber(): Promise<string> {
  const allEmployees = await prisma.employee.findMany({ select: { employeeNumber: true } });
  let maxNum = 0;
  for (const emp of allEmployees) {
    const match = emp.employeeNumber.match(/(\d+)$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maxNum) maxNum = num;
    }
  }
  return `EMP-${(maxNum + 1).toString().padStart(3, '0')}`;
}

// Auto-detect and sync sales reps and lorry drivers from fleet into staff directory
async function syncFleetAndRepsToEmployees() {
  try {
    const [reps, lorries] = await Promise.all([
      prisma.user.findMany({
        where: { role: { in: ['REP', 'rep'] } },
        include: { lorry: true }
      }),
      prisma.lorry.findMany()
    ]);

    // 1. Sync Sales Reps into Employee directory
    for (const rep of reps) {
      const trimmedRepName = rep.fullName.trim();
      const callingName = rep.username?.trim() || trimmedRepName.split(' ')[0];
      const repPhone = rep.phone?.trim() || null;
      const expectedStatus = rep.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';

      // 1. Try finding employee by linked userId
      let emp = await prisma.employee.findFirst({
        where: { userId: rep.id }
      });

      // 2. If not found by userId, try matching unlinked employee by fullName or callingName (case-insensitive)
      if (!emp) {
        const allEmps = await prisma.employee.findMany();
        emp = allEmps.find(e =>
          !e.userId && (
            e.fullName.trim().toLowerCase() === trimmedRepName.toLowerCase() ||
            (e.callingName && e.callingName.trim().toLowerCase() === rep.username.trim().toLowerCase())
          )
        ) || null;
      }

      if (!emp) {
        const employeeNumber = await generateNextEmployeeNumber();
        await prisma.employee.create({
          data: {
            employeeNumber,
            fullName: trimmedRepName,
            callingName,
            phone: repPhone || '077 000 0000',
            designation: 'Sales Representative',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 45000,
            allowances: 5000,
            otHourlyRate: 350,
            commissionRate: 1.5,
            userId: rep.id,
            lorryId: rep.lorryId || null,
            status: expectedStatus,
            joinDate: rep.createdAt || new Date()
          }
        });
      } else {
        const updateData: any = {};
        if (emp.userId !== rep.id) updateData.userId = rep.id;
        if (emp.fullName !== trimmedRepName) updateData.fullName = trimmedRepName;
        if (callingName && emp.callingName !== callingName) updateData.callingName = callingName;
        if (repPhone && emp.phone !== repPhone) updateData.phone = repPhone;
        if (emp.lorryId !== (rep.lorryId || null)) updateData.lorryId = rep.lorryId || null;
        if (emp.status !== expectedStatus) updateData.status = expectedStatus;

        if (Object.keys(updateData).length > 0) {
          await prisma.employee.update({
            where: { id: emp.id },
            data: updateData
          });
        }
      }
    }

    // 2. Sync Lorry Drivers into Employee directory
    for (const lorry of lorries) {
      if (!lorry.driverName || lorry.driverName.trim() === '') continue;

      const trimmedDriverName = lorry.driverName.trim();
      const callingName = trimmedDriverName.split(' ')[0];
      const driverPhone = lorry.driverPhone?.trim() || null;
      const expectedStatus = lorry.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';

      let emp = await prisma.employee.findFirst({
        where: {
          OR: [
            { lorryId: lorry.id, designation: { contains: 'Driver' } },
            { fullName: trimmedDriverName }
          ]
        }
      });

      if (!emp) {
        const employeeNumber = await generateNextEmployeeNumber();
        await prisma.employee.create({
          data: {
            employeeNumber,
            fullName: trimmedDriverName,
            callingName,
            phone: driverPhone || '077 000 0000',
            designation: 'Lorry Driver',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 40000,
            dailyRate: 1500,
            otHourlyRate: 350,
            allowances: 4000,
            commissionRate: 0.5,
            lorryId: lorry.id,
            status: expectedStatus,
            joinDate: lorry.createdAt || new Date()
          }
        });
      } else {
        const updateData: any = {};
        if (emp.lorryId !== lorry.id) updateData.lorryId = lorry.id;
        if (emp.fullName !== trimmedDriverName) updateData.fullName = trimmedDriverName;
        if (callingName && emp.callingName !== callingName) updateData.callingName = callingName;
        if (driverPhone && emp.phone !== driverPhone) {
          updateData.phone = driverPhone;
        }
        if (emp.status !== expectedStatus) updateData.status = expectedStatus;

        if (Object.keys(updateData).length > 0) {
          await prisma.employee.update({
            where: { id: emp.id },
            data: updateData
          });
        }
      }
    }
  } catch (err) {
    console.error('[Sync Fleet & Reps Error]', err);
  }
}

// ========================================================
// 0. AUTHENTICATION & USER MANAGEMENT (ADMIN & ROUTE REPS)
// ========================================================

// Login endpoint (separates Admin vs Rep by role)
app.post('/api/auth/login', async (req: Request, res: Response) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const cleanUsername = String(username).trim();
    const cleanPassword = String(password).trim();

    const user = await prisma.user.findFirst({
      where: {
        username: { equals: cleanUsername },
        status: 'ACTIVE'
      },
      include: {
        lorry: {
          include: {
            route: true
          }
        }
      }
    });

    if (!user || user.password !== cleanPassword) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    return res.json({
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        role: user.role, // 'ADMIN' | 'REP'
        phone: user.phone,
        lorryId: user.lorryId,
        lorry: user.lorry ? {
          id: user.lorry.id,
          vehicleNumber: user.lorry.vehicleNumber,
          driverName: user.lorry.driverName,
          routeId: user.lorry.routeId,
          routeName: user.lorry.route?.name || 'Assigned Route',
          routeCode: user.lorry.route?.code || ''
        } : null
      }
    });
  } catch (err: any) {
    console.error('[API Auth] Login error:', err);
    return res.status(500).json({ error: 'Authentication failed' });
  }
});

// List users (for admin management) with performance targets & progress
app.get('/api/users', async (_req: Request, res: Response) => {
  try {
    const users = await prisma.user.findMany({
      include: {
        lorry: {
          include: {
            route: true
          }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    // Compute month-to-date sales progress for sales reps
    const enhancedUsers = await Promise.all(
      users.map(async (u) => {
        // Same basis as the rep's own target screen: this rep's bills (not cancelled), after
        // discounts, less returns charged to the rep. (Was: every bill on the lorry, cancelled included.)
        let actualSalesThisMonth = 0;
        if (u.role === 'REP') {
          const [mOrders, mReturns] = await Promise.all([
            prisma.order.findMany({
              where: { status: { not: 'CANCELLED' }, createdAt: { gte: startOfMonth } },
              select: { repId: true, lorryId: true, subtotal: true, discountAmount: true }
            }),
            prisma.orderReturn.findMany({
              where: { createdAt: { gte: startOfMonth }, order: { status: { not: 'CANCELLED' } } },
              select: { total: true, attributedLorryId: true, attributedRepId: true, order: { select: { lorryId: true } } }
            })
          ]);
          const gross = mOrders.filter(o => orderBelongsToRep(o, u)).reduce((s, o) => s + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
          const rets = mReturns.filter(r => returnBelongsToRep(r, u)).reduce((s, r) => s + (r.total || 0), 0);
          actualSalesThisMonth = roundMoney(Math.max(0, gross - rets));
        }

        const monthlyTarget = u.monthlyTarget || 0;
        const achievementPercentage =
          monthlyTarget > 0 ? Math.round((actualSalesThisMonth / monthlyTarget) * 100) : 0;

        return {
          ...u,
          actualSalesThisMonth,
          achievementPercentage
        };
      })
    );

    return res.json(enhancedUsers);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Create new user (admin adds reps or admins with targets)
app.post('/api/users', async (req: Request, res: Response) => {
  try {
    const { username, password, fullName, role, phone, lorryId, monthlyTarget, dailyTarget, targetNewClients } = req.body;
    if (!username || !password || !fullName) {
      return res.status(400).json({ error: 'Username, password and full name required' });
    }

    const existing = await prisma.user.findUnique({
      where: { username: String(username).trim() }
    });
    if (existing) {
      return res.status(400).json({ error: 'Username already taken' });
    }

    const user = await prisma.user.create({
      data: {
        username: String(username).trim(),
        password: String(password).trim(),
        fullName: String(fullName).trim(),
        role: role === 'ADMIN' ? 'ADMIN' : 'REP',
        phone: phone ? String(phone).trim() : null,
        lorryId: lorryId || null,
        status: 'ACTIVE',
        monthlyTarget: monthlyTarget ? Number(monthlyTarget) : 0,
        dailyTarget: dailyTarget ? Number(dailyTarget) : 0,
        targetNewClients: targetNewClients ? Number(targetNewClients) : 0
      },
      include: {
        lorry: {
          include: {
            route: true
          }
        }
      }
    });

    if (user.role === 'REP') {
      await syncFleetAndRepsToEmployees();
    }

    return res.status(201).json(user);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Update user / edit username / reset password / update sales targets
app.put('/api/users/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { username, password, fullName, role, phone, lorryId, status, monthlyTarget, dailyTarget, targetNewClients } = req.body;

    const data: any = {};
    if (username !== undefined) {
      const cleanUsername = String(username).trim().toLowerCase();
      if (!cleanUsername) {
        return res.status(400).json({ error: 'Username cannot be empty' });
      }
      const conflict = await prisma.user.findFirst({
        where: {
          username: cleanUsername,
          id: { not: id }
        }
      });
      if (conflict) {
        return res.status(400).json({ error: 'Username already taken' });
      }
      data.username = cleanUsername;
    }
    if (password) data.password = String(password).trim();
    if (fullName) data.fullName = String(fullName).trim();
    if (role) data.role = role === 'ADMIN' ? 'ADMIN' : 'REP';
    if (phone !== undefined) data.phone = phone ? String(phone).trim() : null;
    if (lorryId !== undefined) data.lorryId = lorryId || null;
    if (status) data.status = status;
    if (monthlyTarget !== undefined) data.monthlyTarget = Number(monthlyTarget) || 0;
    if (dailyTarget !== undefined) data.dailyTarget = Number(dailyTarget) || 0;
    if (targetNewClients !== undefined) data.targetNewClients = Number(targetNewClients) || 0;

    const updated = await prisma.user.update({
      where: { id },
      data,
      include: {
        lorry: {
          include: {
            route: true
          }
        }
      }
    });

    await syncFleetAndRepsToEmployees();

    return res.json(updated);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Delete or deactivate user
app.delete('/api/users/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return res.json({ success: true, message: 'User already removed or does not exist' });
    }

    try {
      await prisma.user.delete({ where: { id } });
      await prisma.employee.updateMany({
        where: { userId: id },
        data: { status: 'INACTIVE', userId: null }
      });
    } catch {
      await prisma.user.update({
        where: { id },
        data: { status: 'INACTIVE', lorryId: null }
      });
      await prisma.employee.updateMany({
        where: { userId: id },
        data: { status: 'INACTIVE' }
      });
    }

    await syncFleetAndRepsToEmployees();

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Live Target & Achieved Progress for Mobile Sales Rep
// Rep attribution: a bill belongs to the rep who made it, and a return reduces the
// rep who made the original bill. Records saved before reps were stored on bills
// fall back to the rep's assigned lorry.
const orderBelongsToRep = (o: any, rep: { id: string; lorryId?: string | null }) =>
  o.repId ? o.repId === rep.id : (!!rep.lorryId && o.lorryId === rep.lorryId);
const returnBelongsToRep = (ret: any, rep: { id: string; lorryId?: string | null }) =>
  ret.attributedRepId
    ? ret.attributedRepId === rep.id
    : (!!rep.lorryId && (ret.attributedLorryId || ret.order?.lorryId) === rep.lorryId);

app.get('/api/reps/my-targets', async (req: Request, res: Response) => {
  try {
    const { userId, lorryId } = req.query;

    let targetUser: any = null;
    if (userId && typeof userId === 'string') {
      targetUser = await prisma.user.findUnique({
        where: { id: userId },
        include: { lorry: { include: { route: true } } }
      });
    }

    // Fallback if userId not provided or not found: find active REP user
    if (!targetUser) {
      targetUser = await prisma.user.findFirst({
        where: { role: 'REP', status: 'ACTIVE' },
        include: { lorry: { include: { route: true } } }
      });
    }

    // Final fallback to any user
    if (!targetUser) {
      targetUser = await prisma.user.findFirst({
        include: { lorry: { include: { route: true } } }
      });
    }

    const effectiveLorryId = (lorryId as string) || targetUser?.lorryId || null;

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);

    const orderWhereToday: any = {
      status: { not: 'CANCELLED' },
      createdAt: { gte: startOfDay }
    };

    const orderWhereMonth: any = {
      status: { not: 'CANCELLED' },
      createdAt: { gte: startOfMonth }
    };

    // Bills made by this rep (older bills without a rep fall back to the rep's lorry)
    const scopedRepId: string | null = targetUser?.role === 'REP' ? targetUser.id : null;
    const lorryReturnScope: any[] = effectiveLorryId
      ? [{ attributedLorryId: effectiveLorryId }, { attributedLorryId: null, order: { lorryId: effectiveLorryId } }]
      : [];
    const repOrderScope: any = scopedRepId
      ? { OR: [{ repId: scopedRepId }, ...(effectiveLorryId ? [{ repId: null, lorryId: effectiveLorryId }] : [])] }
      : (effectiveLorryId ? { lorryId: effectiveLorryId } : {});
    const repReturnScope: any = scopedRepId
      ? { OR: [{ attributedRepId: scopedRepId }, ...lorryReturnScope.map(s => ({ attributedRepId: null, ...s }))] }
      : (lorryReturnScope.length ? { OR: lorryReturnScope } : {});
    Object.assign(orderWhereToday, repOrderScope);
    Object.assign(orderWhereMonth, repOrderScope);

    const [todayOrders, monthOrders, todayReturns, monthReturns] = await Promise.all([
      prisma.order.findMany({
        where: orderWhereToday,
        select: { id: true, subtotal: true, discountAmount: true }
      }),
      prisma.order.findMany({
        where: orderWhereMonth,
        select: { id: true, subtotal: true, discountAmount: true }
      }),
      prisma.orderReturn.findMany({
        where: {
          createdAt: { gte: startOfDay },
          order: { status: { not: 'CANCELLED' } },
          ...repReturnScope
        },
        select: { total: true }
      }),
      prisma.orderReturn.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          order: { status: { not: 'CANCELLED' } },
          ...repReturnScope
        },
        select: { total: true }
      })
    ]);

    const grossToday = todayOrders.reduce((s, o) => s + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
    const todayReturnsDeducted = todayReturns.reduce((s, r) => s + (r.total || 0), 0);
    const achievedToday = Math.max(0, grossToday - todayReturnsDeducted);
    const todayBillsCount = todayOrders.length;

    const grossMonth = monthOrders.reduce((s, o) => s + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
    const monthReturnsDeducted = monthReturns.reduce((s, r) => s + (r.total || 0), 0);
    const achievedMonth = Math.max(0, grossMonth - monthReturnsDeducted);
    const monthBillsCount = monthOrders.length;

    const dailyTarget = targetUser?.dailyTarget || 20000;
    const monthlyTarget = targetUser?.monthlyTarget || 500000;
    const targetNewClients = targetUser?.targetNewClients || 5;

    const dailyPercentage = dailyTarget > 0 ? Math.round((achievedToday / dailyTarget) * 100) : 0;
    const monthlyPercentage = monthlyTarget > 0 ? Math.round((achievedMonth / monthlyTarget) * 100) : 0;
    const dailyRemaining = Math.max(0, dailyTarget - achievedToday);
    const monthlyRemaining = Math.max(0, monthlyTarget - achievedMonth);

    return res.json({
      dailyTarget,
      monthlyTarget,
      targetNewClients,
      achievedToday,
      achievedMonth,
      todayReturnsDeducted,
      monthReturnsDeducted,
      todayBillsCount,
      monthBillsCount,
      dailyPercentage,
      monthlyPercentage,
      dailyRemaining,
      monthlyRemaining,
      repName: targetUser?.fullName || 'Sales Rep',
      lorryVehicle: targetUser?.lorry?.vehicleNumber || null,
      routeName: targetUser?.lorry?.route?.name || null
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ========================================================
// 0.2 BACKUP & DATA MIGRATION ENGINE (CLOUD -> OFFLINE DESKTOP)
// ========================================================

// 1. Export complete system snapshot as JSON
app.get('/api/backup/export', async (_req: Request, res: Response) => {
  try {
    const settings = await getSettings();
    const [
      users,
      suppliers,
      products,
      routes,
      lorries,
      lorryStocks,
      customers,
      loadings,
      orders,
      customerPayments,
      billPaymentAllocations,
      expenses,
      recipes,
      productionRuns,
      employees,
      attendances,
      salaryAdvances,
      payrolls
    ] = await Promise.all([
      prisma.user.findMany(),
      prisma.supplier.findMany(),
      prisma.product.findMany(),
      prisma.route.findMany(),
      prisma.lorry.findMany(),
      prisma.lorryStock.findMany(),
      prisma.customer.findMany(),
      prisma.lorryLoading.findMany({ include: { items: true } }),
      prisma.order.findMany({ include: { items: true, returns: true } }),
      prisma.customerPayment.findMany(),
      prisma.billPaymentAllocation.findMany(),
      prisma.expense.findMany(),
      prisma.recipe.findMany({ include: { items: true } }),
      prisma.productionRun.findMany({ include: { items: true } }),
      prisma.employee.findMany(),
      prisma.attendance.findMany(),
      prisma.salaryAdvance.findMany(),
      prisma.payroll.findMany()
    ]);

    const backupPayload = {
      version: '1.0.0',
      system: 'Distributor Pro Enterprise',
      exportedAt: new Date().toISOString(),
      counts: {
        users: users.length,
        suppliers: suppliers.length,
        products: products.length,
        routes: routes.length,
        lorries: lorries.length,
        customers: customers.length,
        loadings: loadings.length,
        orders: orders.length,
        payments: customerPayments.length,
        allocations: billPaymentAllocations.length,
        expenses: expenses.length,
        recipes: recipes.length,
        productionRuns: productionRuns.length,
        employees: employees.length,
        attendances: attendances.length,
        salaryAdvances: salaryAdvances.length,
        payrolls: payrolls.length
      },
      data: {
        settings,
        users,
        suppliers,
        products,
        routes,
        lorries,
        lorryStocks,
        customers,
        loadings,
        orders,
        customerPayments,
        billPaymentAllocations,
        expenses,
        recipes,
        productionRuns,
        employees,
        attendances,
        salaryAdvances,
        payrolls
      }
    };

    const filename = `distributor_backup_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/json');
    return res.json(backupPayload);
  } catch (err: any) {
    console.error('[Backup Export Error]', err);
    return res.status(500).json({ error: 'Failed to generate backup: ' + err.message });
  }
});

// 2. Ingest and restore JSON snapshot into local database
app.post('/api/backup/import', async (req: Request, res: Response) => {
  try {
    const backup = req.body;
    const data = backup.data || backup;
    if (!data) {
      return res.status(400).json({ error: 'Invalid backup format: missing "data" node.' });
    }

    const {
      settings,
      users = [],
      suppliers = [],
      products = [],
      routes = [],
      lorries = [],
      lorryStocks = [],
      customers = [],
      loadings = [],
      orders = [],
      customerPayments = [],
      billPaymentAllocations = [],
      expenses = [],
      recipes = [],
      productionRuns = [],
      employees = [],
      attendances = [],
      salaryAdvances = [],
      payrolls = []
    } = data;

    // 0. Settings
    if (settings) {
      await saveSettings(settings);
    }

    console.log('[Backup Restore] Purging existing local tables before restoring cloud snapshot...');
    // Clean existing tables in reverse foreign-key dependency order to prevent duplicate code collisions
    await prisma.billPaymentAllocation.deleteMany();
    await prisma.customerPayment.deleteMany();
    await prisma.orderReturn.deleteMany();
    await prisma.orderItem.deleteMany();
    await prisma.order.deleteMany();
    await prisma.lorryLoadingItem.deleteMany();
    await prisma.lorryLoading.deleteMany();
    await prisma.purchaseOrderItem.deleteMany();
    await prisma.purchaseOrder.deleteMany();
    await prisma.payroll.deleteMany();
    await prisma.salaryAdvance.deleteMany();
    await prisma.attendance.deleteMany();
    await prisma.expense.deleteMany();
    await prisma.lorryStock.deleteMany();
    await prisma.stockMovement.deleteMany();
    await prisma.productionRunItem.deleteMany();
    await prisma.productionRun.deleteMany();
    await prisma.recipeItem.deleteMany();
    await prisma.recipe.deleteMany();
    await prisma.customer.deleteMany();
    await prisma.product.deleteMany();
    await prisma.supplier.deleteMany();
    await prisma.employee.deleteMany();
    await prisma.user.deleteMany();
    await prisma.lorry.deleteMany();
    await prisma.route.deleteMany();

    console.log('[Backup Restore] Ingesting cloud records in topological order...');

    // Sets to prevent duplicate unique keys if present in corrupted exports
    const seenRouteCodes = new Set<string>();
    const validRouteIds = new Set<string>();

    // 1. Routes (first, before lorries & customers)
    for (let i = 0; i < routes.length; i++) {
      const r = routes[i];
      let code = (r.code || `R-${i + 1}`).trim();
      if (seenRouteCodes.has(code.toLowerCase())) {
        code = `${code}-${i + 1}`;
      }
      seenRouteCodes.add(code.toLowerCase());

      const created = await prisma.route.create({
        data: {
          id: r.id,
          code,
          name: r.name || `Route ${code}`,
          description: r.description || null
        }
      });
      validRouteIds.add(created.id);
    }

    // 2. Lorries
    const seenVehicleNumbers = new Set<string>();
    const validLorryIds = new Set<string>();

    for (let i = 0; i < lorries.length; i++) {
      const l = lorries[i];
      let vehicleNum = (l.vehicleNumber || `VEH-${i + 1}`).trim();
      if (seenVehicleNumbers.has(vehicleNum.toLowerCase())) {
        vehicleNum = `${vehicleNum}-${i + 1}`;
      }
      seenVehicleNumbers.add(vehicleNum.toLowerCase());

      const routeId = (l.routeId && validRouteIds.has(l.routeId)) ? l.routeId : null;

      const created = await prisma.lorry.create({
        data: {
          id: l.id,
          vehicleNumber: vehicleNum,
          driverName: l.driverName || 'Driver',
          driverPhone: l.driverPhone || null,
          routeId,
          status: l.status || 'ACTIVE'
        }
      });
      validLorryIds.add(created.id);
    }

    // 3. Users
    const seenUsernames = new Set<string>();
    const validUserIds = new Set<string>();

    for (let i = 0; i < users.length; i++) {
      const u = users[i];
      let uname = (u.username || `user_${i + 1}`).trim();
      if (seenUsernames.has(uname.toLowerCase())) {
        uname = `${uname}_${i + 1}`;
      }
      seenUsernames.add(uname.toLowerCase());

      const lorryId = (u.lorryId && validLorryIds.has(u.lorryId)) ? u.lorryId : null;

      const created = await prisma.user.create({
        data: {
          id: u.id,
          username: uname,
          password: u.password || 'password123',
          fullName: u.fullName || uname,
          role: u.role || 'REP',
          phone: u.phone || null,
          lorryId,
          status: u.status || 'ACTIVE',
          monthlyTarget: Number(u.monthlyTarget) || 0,
          dailyTarget: Number(u.dailyTarget) || 0,
          targetNewClients: Number(u.targetNewClients) || 0
        }
      });
      validUserIds.add(created.id);
    }

    // Ensure default admin user exists
    const hasAdmin = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
    if (!hasAdmin) {
      const adminUser = await prisma.user.create({
        data: {
          username: 'admin',
          password: 'admin123',
          fullName: 'Administrator',
          role: 'ADMIN'
        }
      });
      validUserIds.add(adminUser.id);
    }

    // 4. Suppliers
    const seenSupplierCodes = new Set<string>();
    const validSupplierIds = new Set<string>();

    for (let i = 0; i < suppliers.length; i++) {
      const s = suppliers[i];
      let scode = (s.code || `SUP-${i + 1}`).trim();
      if (seenSupplierCodes.has(scode.toLowerCase())) {
        scode = `${scode}-${i + 1}`;
      }
      seenSupplierCodes.add(scode.toLowerCase());

      const created = await prisma.supplier.create({
        data: {
          id: s.id,
          code: scode,
          name: s.name || `Supplier ${scode}`,
          contactPerson: s.contactPerson || null,
          phone: s.phone || '0000000000',
          email: s.email || null,
          address: s.address || null,
          city: s.city || 'Colombo',
          paymentTerms: s.paymentTerms || 'NET 30',
          outstandingBalance: Number(s.outstandingBalance) || 0
        }
      });
      validSupplierIds.add(created.id);
    }

    // 5. Products
    const seenProductSkus = new Set<string>();
    const validProductIds = new Set<string>();

    for (let i = 0; i < products.length; i++) {
      const p = products[i];
      let sku = (p.sku || `SKU-${i + 1}`).trim().toUpperCase();
      if (seenProductSkus.has(sku.toLowerCase())) {
        sku = `${sku}-${i + 1}`;
      }
      seenProductSkus.add(sku.toLowerCase());

      const supplierId = (p.supplierId && validSupplierIds.has(p.supplierId)) ? p.supplierId : null;

      const created = await prisma.product.create({
        data: {
          id: p.id,
          sku,
          name: p.name || `Product ${sku}`,
          category: p.category || 'General',
          unit: p.unit || 'Unit',
          unitPrice: Number(p.unitPrice) || 0,
          costPrice: Number(p.costPrice) || 0,
          currentStock: Number(p.currentStock) || 0,
          freeStock: Number(p.freeStock) || 0,
          damageStock: Number(p.damageStock) || 0,
          minStockAlert: Number(p.minStockAlert) || 10,
          freeRatioBuy: Number(p.freeRatioBuy) || 0,
          freeRatioGet: Number(p.freeRatioGet) || 0,
          discountPercent: Math.min(100, Math.max(0, Number(p.discountPercent) || 0)),
          isRawMaterial: Boolean(p.isRawMaterial),
          isFilling: Boolean(p.isFilling),
          supplierId
        }
      });
      validProductIds.add(created.id);
    }

    // 6. Lorry Stocks
    for (const ls of lorryStocks) {
      if (validLorryIds.has(ls.lorryId) && validProductIds.has(ls.productId)) {
        await prisma.lorryStock.create({
          data: {
            id: ls.id,
            lorryId: ls.lorryId,
            productId: ls.productId,
            quantity: Number(ls.quantity) || 0
          }
        });
      }
    }

    // 7. Customers
    const seenCustomerCodes = new Set<string>();
    const validCustomerIds = new Set<string>();

    for (let i = 0; i < customers.length; i++) {
      const c = customers[i];
      let ccode = (c.code || `CUST-${(i + 1).toString().padStart(3, '0')}`).trim();
      if (seenCustomerCodes.has(ccode.toLowerCase())) {
        ccode = `${ccode}-${i + 1}`;
      }
      seenCustomerCodes.add(ccode.toLowerCase());

      const routeId = (c.routeId && validRouteIds.has(c.routeId)) ? c.routeId : null;

      const created = await prisma.customer.create({
        data: {
          id: c.id,
          code: ccode,
          name: c.name || `Customer ${ccode}`,
          companyName: c.companyName || null,
          phone: c.phone || '0000000000',
          deliveryAddress: c.deliveryAddress || 'Address',
          city: c.city || 'Local',
          routeId,
          pricingTier: c.pricingTier || 'STANDARD',
          creditLimit: Number(c.creditLimit) || 50000,
          discountPercentage: Number(c.discountPercentage) || 0,
          outstandingBalance: Number(c.outstandingBalance) || 0,
          maxCreditInvoices: Number(c.maxCreditInvoices) || 1
        }
      });
      validCustomerIds.add(created.id);
    }

    // 8. Loadings and Loading Items
    const seenLoadingNumbers = new Set<string>();

    for (let i = 0; i < loadings.length; i++) {
      const ld = loadings[i];
      let lnum = (ld.loadingNumber || `LOAD-${i + 1}`).trim();
      if (seenLoadingNumbers.has(lnum.toLowerCase())) {
        lnum = `${lnum}-${i + 1}`;
      }
      seenLoadingNumbers.add(lnum.toLowerCase());

      const lorryId = (ld.lorryId && validLorryIds.has(ld.lorryId)) ? ld.lorryId : Array.from(validLorryIds)[0];
      if (!lorryId) continue;

      const routeId = (ld.routeId && validRouteIds.has(ld.routeId)) ? ld.routeId : null;

      await prisma.lorryLoading.create({
        data: {
          id: ld.id,
          loadingNumber: lnum,
          lorryId,
          routeId,
          date: ld.date ? new Date(ld.date) : new Date(),
          status: ld.status || 'LOADED',
          notes: ld.notes || null,
          totalLoadedItems: Number(ld.totalLoadedItems) || 0,
          totalSoldItems: Number(ld.totalSoldItems) || 0,
          totalFreeItems: Number(ld.totalFreeItems) || 0,
          totalReturnedItems: Number(ld.totalReturnedItems) || 0,
          totalSalesAmount: Number(ld.totalSalesAmount) || 0,
          cashCollected: Number(ld.cashCollected) || 0
        }
      });

      if (Array.isArray(ld.items)) {
        for (const item of ld.items) {
          if (validProductIds.has(item.productId)) {
            await prisma.lorryLoadingItem.create({
              data: {
                id: item.id,
                loadingId: ld.id,
                productId: item.productId,
                loadedQty: Number(item.loadedQty) || 0,
                soldQty: Number(item.soldQty) || 0,
                freeQty: Number(item.freeQty) || 0,
                returnedQty: Number(item.returnedQty) || 0,
                discrepancyQty: Number(item.discrepancyQty) || 0
              }
            });
          }
        }
      }
    }

    // 9. Orders & Order Items
    const seenOrderNumbers = new Set<string>();
    const validOrderIds = new Set<string>();

    for (let i = 0; i < orders.length; i++) {
      const ord = orders[i];
      let onum = (ord.orderNumber || `ORD-${i + 1}`).trim();
      if (seenOrderNumbers.has(onum.toLowerCase())) {
        onum = `${onum}-${i + 1}`;
      }
      seenOrderNumbers.add(onum.toLowerCase());

      const customerId = (ord.customerId && validCustomerIds.has(ord.customerId))
        ? ord.customerId
        : Array.from(validCustomerIds)[0];

      if (!customerId) continue;

      const lorryId = (ord.lorryId && validLorryIds.has(ord.lorryId)) ? ord.lorryId : null;
      const routeId = (ord.routeId && validRouteIds.has(ord.routeId)) ? ord.routeId : null;

      const createdOrder = await prisma.order.create({
        data: {
          id: ord.id,
          orderNumber: onum,
          paperBillNumber: ord.paperBillNumber || null,
          customerId,
          lorryId,
          routeId,
          subtotal: Number(ord.subtotal) || 0,
          discountAmount: Number(ord.discountAmount) || 0,
          taxAmount: Number(ord.taxAmount) || 0,
          netTotal: Number(ord.netTotal) || 0,
          cashReceived: Number(ord.cashReceived) || 0,
          paidAmount: Number(ord.paidAmount) || 0,
          balanceAmount: Number(ord.balanceAmount) || 0,
          paymentMethod: ord.paymentMethod || 'CASH',
          paymentStatus: ord.paymentStatus || 'PAID',
          status: ord.status || 'COMPLETED',
          notes: ord.notes || null,
          createdAt: ord.createdAt ? new Date(ord.createdAt) : new Date()
        }
      });
      validOrderIds.add(createdOrder.id);

      if (Array.isArray(ord.items)) {
        for (const it of ord.items) {
          if (validProductIds.has(it.productId)) {
            await prisma.orderItem.create({
              data: {
                id: it.id,
                orderId: ord.id,
                productId: it.productId,
                unitPrice: Number(it.unitPrice) || 0,
                quantity: Number(it.quantity) || 1,
                freeQuantity: Number(it.freeQuantity) || 0,
                lineTotal: Number(it.lineTotal) || 0
              }
            });
          }
        }
      }

      if (Array.isArray(ord.returns)) {
        for (const ret of ord.returns) {
          if (validProductIds.has(ret.productId)) {
            await prisma.orderReturn.create({
              data: {
                id: ret.id,
                orderId: ord.id,
                productId: ret.productId,
                quantity: Number(ret.quantity) || 0,
                unitPrice: Number(ret.unitPrice) || 0,
                total: Number(ret.total) || 0,
                returnType: ret.returnType || 'DAMAGE',
                reason: ret.reason || null
              }
            });
          }
        }
      }
    }

    // 10. Customer Payments
    const seenReceiptNumbers = new Set<string>();
    const validPaymentIds = new Set<string>();

    for (let i = 0; i < customerPayments.length; i++) {
      const cp = customerPayments[i];
      let rnum = (cp.receiptNumber || `RCPT-${i + 1}`).trim();
      if (seenReceiptNumbers.has(rnum.toLowerCase())) {
        rnum = `${rnum}-${i + 1}`;
      }
      seenReceiptNumbers.add(rnum.toLowerCase());

      const customerId = (cp.customerId && validCustomerIds.has(cp.customerId))
        ? cp.customerId
        : Array.from(validCustomerIds)[0];

      if (!customerId) continue;

      const lorryId = (cp.lorryId && validLorryIds.has(cp.lorryId)) ? cp.lorryId : null;

      const createdPayment = await prisma.customerPayment.create({
        data: {
          id: cp.id,
          receiptNumber: rnum,
          customerId,
          lorryId,
          amount: Number(cp.amount) || 0,
          paymentMethod: cp.paymentMethod || 'CASH',
          chequeNumber: cp.chequeNumber || null,
          bankName: cp.bankName || null,
          chequeDate: cp.chequeDate ? new Date(cp.chequeDate) : null,
          chequeStatus: cp.chequeStatus || 'PENDING',
          depositDate: cp.depositDate ? new Date(cp.depositDate) : null,
          clearedDate: cp.clearedDate ? new Date(cp.clearedDate) : null,
          bouncedDate: cp.bouncedDate ? new Date(cp.bouncedDate) : null,
          depositBank: cp.depositBank || null,
          bounceReason: cp.bounceReason || null,
          reference: cp.reference || null,
          notes: cp.notes || null,
          collectedBy: cp.collectedBy || null,
          createdAt: cp.createdAt ? new Date(cp.createdAt) : new Date()
        }
      });
      validPaymentIds.add(createdPayment.id);
    }

    // 11. Bill Payment Allocations
    for (const bpa of billPaymentAllocations) {
      if (validPaymentIds.has(bpa.paymentId) && validOrderIds.has(bpa.orderId)) {
        await prisma.billPaymentAllocation.create({
          data: {
            id: bpa.id,
            paymentId: bpa.paymentId,
            orderId: bpa.orderId,
            amount: Number(bpa.amount) || 0
          }
        });
      }
    }

    // 12. Expenses
    const seenExpenseNumbers = new Set<string>();

    for (let i = 0; i < expenses.length; i++) {
      const exp = expenses[i];
      let expNum = (exp.expenseNumber || `EXP-${i + 1}`).trim();
      if (seenExpenseNumbers.has(expNum.toLowerCase())) {
        expNum = `${expNum}-${i + 1}`;
      }
      seenExpenseNumbers.add(expNum.toLowerCase());

      const lorryId = (exp.lorryId && validLorryIds.has(exp.lorryId)) ? exp.lorryId : null;

      await prisma.expense.create({
        data: {
          id: exp.id,
          expenseNumber: expNum,
          category: exp.category || 'General',
          title: exp.title || 'Expense',
          amount: Number(exp.amount) || 0,
          paymentMethod: exp.paymentMethod || 'CASH',
          referenceNumber: exp.referenceNumber || null,
          paidTo: exp.paidTo || null,
          notes: exp.notes || null,
          lorryId,
          date: exp.date ? new Date(exp.date) : new Date(),
          createdAt: exp.createdAt ? new Date(exp.createdAt) : new Date()
        }
      });
    }

    // 13. Recipes & Recipe Items
    const seenRecipeCodes = new Set<string>();
    const validRecipeIds = new Set<string>();

    for (let i = 0; i < recipes.length; i++) {
      const r = recipes[i];
      let rcode = (r.code || `BOM-${i + 1}`).trim();
      if (seenRecipeCodes.has(rcode.toLowerCase())) {
        rcode = `${rcode}-${i + 1}`;
      }
      seenRecipeCodes.add(rcode.toLowerCase());

      const productId = (r.productId && validProductIds.has(r.productId))
        ? r.productId
        : Array.from(validProductIds)[0];

      if (!productId) continue;

      const createdRecipe = await prisma.recipe.create({
        data: {
          id: r.id,
          code: rcode,
          name: r.name || `Recipe ${rcode}`,
          productId,
          outputYield: Number(r.outputYield) || 1,
          estimatedOverheadCost: Number(r.estimatedOverheadCost) || 0,
          notes: r.notes || null
        }
      });
      validRecipeIds.add(createdRecipe.id);

      if (Array.isArray(r.items)) {
        for (const item of r.items) {
          if (validProductIds.has(item.componentProductId)) {
            await prisma.recipeItem.create({
              data: {
                id: item.id,
                recipeId: r.id,
                componentProductId: item.componentProductId,
                quantity: Number(item.quantity) || 0,
                notes: item.notes || null
              }
            });
          }
        }
      }
    }

    // 14. Production Runs & Items
    const seenBatchNumbers = new Set<string>();

    for (let i = 0; i < productionRuns.length; i++) {
      const pr = productionRuns[i];
      let bnum = (pr.batchNumber || `BATCH-${i + 1}`).trim();
      if (seenBatchNumbers.has(bnum.toLowerCase())) {
        bnum = `${bnum}-${i + 1}`;
      }
      seenBatchNumbers.add(bnum.toLowerCase());

      const recipeId = (pr.recipeId && validRecipeIds.has(pr.recipeId))
        ? pr.recipeId
        : Array.from(validRecipeIds)[0];

      if (!recipeId) continue;

      await prisma.productionRun.create({
        data: {
          id: pr.id,
          batchNumber: bnum,
          recipeId,
          targetQuantity: Number(pr.targetQuantity) || 1,
          actualQuantity: Number(pr.actualQuantity) || 0,
          status: pr.status || 'COMPLETED',
          totalRawMaterialCost: Number(pr.totalRawMaterialCost) || 0,
          overheadCost: Number(pr.overheadCost) || 0,
          totalProductionCost: Number(pr.totalProductionCost) || 0,
          unitCost: Number(pr.unitCost) || 0,
          producedBy: pr.producedBy || null,
          notes: pr.notes || null,
          startDate: pr.startDate ? new Date(pr.startDate) : new Date(),
          completedAt: pr.completedAt ? new Date(pr.completedAt) : null
        }
      });

      if (Array.isArray(pr.items)) {
        for (const it of pr.items) {
          if (validProductIds.has(it.productId)) {
            await prisma.productionRunItem.create({
              data: {
                id: it.id,
                productionRunId: pr.id,
                productId: it.productId,
                plannedQuantity: Number(it.plannedQuantity) || 0,
                actualQuantity: Number(it.actualQuantity) || 0,
                unitCost: Number(it.unitCost) || 0,
                lineCost: Number(it.lineCost) || 0
              }
            });
          }
        }
      }
    }

    // 15. Employees
    const seenEmployeeNumbers = new Set<string>();
    const validEmployeeIds = new Set<string>();

    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      let empNum = (emp.employeeNumber || `EMP-${(i + 1).toString().padStart(3, '0')}`).trim();
      if (seenEmployeeNumbers.has(empNum.toLowerCase())) {
        empNum = `${empNum}-${i + 1}`;
      }
      seenEmployeeNumbers.add(empNum.toLowerCase());

      const userId = (emp.userId && validUserIds.has(emp.userId)) ? emp.userId : null;
      const lorryId = (emp.lorryId && validLorryIds.has(emp.lorryId)) ? emp.lorryId : null;

      const createdEmp = await prisma.employee.create({
        data: {
          id: emp.id,
          employeeNumber: empNum,
          fullName: emp.fullName || `Employee ${empNum}`,
          callingName: emp.callingName || null,
          nicNumber: emp.nicNumber || null,
          phone: emp.phone || '0000000000',
          address: emp.address || null,
          designation: emp.designation || 'Staff',
          department: emp.department || 'SALES_FLEET',
          employmentType: emp.employmentType || 'FULL_TIME',
          joinDate: emp.joinDate ? new Date(emp.joinDate) : new Date(),
          status: emp.status || 'ACTIVE',
          basicSalary: Number(emp.basicSalary) || 0,
          dailyRate: Number(emp.dailyRate) || 0,
          otHourlyRate: Number(emp.otHourlyRate) || 0,
          allowances: Number(emp.allowances) || 0,
          commissionRate: Number(emp.commissionRate) || 0,
          bankName: emp.bankName || null,
          branchName: emp.branchName || null,
          accountNumber: emp.accountNumber || null,
          epfNumber: emp.epfNumber || null,
          userId,
          lorryId,
          notes: emp.notes || null
        }
      });
      validEmployeeIds.add(createdEmp.id);
    }

    // 16. Attendances
    for (const att of attendances) {
      if (validEmployeeIds.has(att.employeeId)) {
        await prisma.attendance.create({
          data: {
            id: att.id,
            employeeId: att.employeeId,
            date: att.date ? new Date(att.date) : new Date(),
            status: att.status || 'PRESENT',
            checkInTime: att.checkInTime || null,
            checkOutTime: att.checkOutTime || null,
            otHours: Number(att.otHours) || 0,
            notes: att.notes || null
          }
        });
      }
    }

    // 17. Salary Advances
    const seenAdvanceNumbers = new Set<string>();

    for (let i = 0; i < salaryAdvances.length; i++) {
      const adv = salaryAdvances[i];
      let advNum = (adv.advanceNumber || `ADV-${i + 1}`).trim();
      if (seenAdvanceNumbers.has(advNum.toLowerCase())) {
        advNum = `${advNum}-${i + 1}`;
      }
      seenAdvanceNumbers.add(advNum.toLowerCase());

      if (validEmployeeIds.has(adv.employeeId)) {
        await prisma.salaryAdvance.create({
          data: {
            id: adv.id,
            advanceNumber: advNum,
            employeeId: adv.employeeId,
            amount: Number(adv.amount) || 0,
            date: adv.date ? new Date(adv.date) : new Date(),
            reason: adv.reason || null,
            paymentMethod: adv.paymentMethod || 'CASH',
            status: adv.status || 'PENDING',
            payrollId: adv.payrollId || null,
            notes: adv.notes || null
          }
        });
      }
    }

    // 18. Payrolls
    const seenPayslipNumbers = new Set<string>();

    for (let i = 0; i < payrolls.length; i++) {
      const pay = payrolls[i];
      let payNum = (pay.payslipNumber || `PAY-${i + 1}`).trim();
      if (seenPayslipNumbers.has(payNum.toLowerCase())) {
        payNum = `${payNum}-${i + 1}`;
      }
      seenPayslipNumbers.add(payNum.toLowerCase());

      if (validEmployeeIds.has(pay.employeeId)) {
        await prisma.payroll.create({
          data: {
            id: pay.id,
            payslipNumber: payNum,
            employeeId: pay.employeeId,
            month: pay.month || 1,
            year: pay.year || new Date().getFullYear(),
            workedDays: Number(pay.workedDays) || 0,
            absentDays: Number(pay.absentDays) || 0,
            leaveDays: Number(pay.leaveDays) || 0,
            otHours: Number(pay.otHours) || 0,
            basicSalary: Number(pay.basicSalary) || 0,
            otAmount: Number(pay.otAmount) || 0,
            allowances: Number(pay.allowances) || 0,
            salesCommission: Number(pay.salesCommission) || 0,
            performanceBonus: Number(pay.performanceBonus) || 0,
            grossEarnings: Number(pay.grossEarnings) || 0,
            advancesDeducted: Number(pay.advancesDeducted) || 0,
            epfDeduction: Number(pay.epfDeduction) || 0,
            employerEpf: Number(pay.employerEpf) || 0,
            employerEtf: Number(pay.employerEtf) || 0,
            otherDeductions: Number(pay.otherDeductions) || 0,
            totalDeductions: Number(pay.totalDeductions) || 0,
            netPayable: Number(pay.netPayable) || 0,
            paymentStatus: pay.paymentStatus || 'PAID',
            paymentMethod: pay.paymentMethod || 'CASH',
            paidAt: pay.paidAt ? new Date(pay.paidAt) : null,
            expenseId: pay.expenseId || null,
            notes: pay.notes || null
          }
        });
      }
    }

    console.log('[Backup Restore] Snapshot restored successfully!');

    return res.json({
      success: true,
      message: 'Cloud backup successfully restored into database!',
      importedCounts: {
        users: users.length,
        suppliers: suppliers.length,
        products: products.length,
        routes: routes.length,
        lorries: lorries.length,
        customers: customers.length,
        loadings: loadings.length,
        orders: orders.length,
        payments: customerPayments.length,
        expenses: expenses.length,
        recipes: recipes.length,
        productionRuns: productionRuns.length,
        employees: employees.length,
        attendances: attendances.length,
        salaryAdvances: salaryAdvances.length,
        payrolls: payrolls.length
      }
    });
  } catch (err: any) {
    console.error('[Backup Import Error]', err);
    return res.status(500).json({ error: 'Failed to restore backup: ' + err.message });
  }
});

// Purge all demo/transactional data and retain only default admin account
app.post('/api/database/wipe-all', async (_req: Request, res: Response) => {
  try {
    await prisma.billPaymentAllocation.deleteMany();
    await prisma.customerPayment.deleteMany();
    await prisma.orderReturn.deleteMany();
    await prisma.orderItem.deleteMany();
    await prisma.order.deleteMany();
    await prisma.lorryLoadingItem.deleteMany();
    await prisma.lorryLoading.deleteMany();
    await prisma.purchaseOrderItem.deleteMany();
    await prisma.purchaseOrder.deleteMany();
    await prisma.payroll.deleteMany();
    await prisma.salaryAdvance.deleteMany();
    await prisma.attendance.deleteMany();
    await prisma.expense.deleteMany();
    await prisma.lorryStock.deleteMany();
    await prisma.stockMovement.deleteMany();
    await prisma.productionRunItem.deleteMany();
    await prisma.productionRun.deleteMany();
    await prisma.recipeItem.deleteMany();
    await prisma.recipe.deleteMany();
    await prisma.customer.deleteMany();
    await prisma.product.deleteMany();
    await prisma.supplier.deleteMany();
    await prisma.employee.deleteMany();
    await prisma.user.deleteMany();
    await prisma.lorry.deleteMany();
    await prisma.route.deleteMany();

    await prisma.user.create({
      data: {
        username: 'admin',
        password: 'admin123',
        fullName: 'Administrator',
        role: 'ADMIN'
      }
    });

    return res.json({
      success: true,
      message: 'All demo and test data purged successfully. Database is now completely clean.'
    });
  } catch (err: any) {
    console.error('[Database Wipe Error]', err);
    return res.status(500).json({ error: 'Failed to wipe database: ' + err.message });
  }
});

// ========================================================
// 1. INVENTORY & WAREHOUSE MANAGEMENT
// ========================================================

// List all products
app.get('/api/products', async (req: Request, res: Response) => {
  try {
    const { lowStock, search, isRawMaterial } = req.query;
    const where: any = {};

    if (search && typeof search === 'string') {
      where.OR = [
        { name: textMatch(search) },
        { sku: textMatch(search) },
        { category: textMatch(search) }
      ];
    }

    if (isRawMaterial !== undefined && isRawMaterial !== 'ALL') {
      where.isRawMaterial = isRawMaterial === 'true';
    }

    const products = await prisma.product.findMany({
      where,
      include: {
        supplier: true,
        lorryStocks: {
          include: { lorry: true }
        }
      },
      orderBy: { name: 'asc' }
    });

    if (lowStock === 'true') {
      const filtered = products.filter(p => p.currentStock <= p.minStockAlert);
      return res.json(filtered);
    }

    res.json(products);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create product
app.post('/api/products', async (req: Request, res: Response) => {
  try {
    const { sku, name, category, unit, unitPrice, costPrice, currentStock, freeStock, minStockAlert, freeRatioBuy, freeRatioGet, discountPercent, isRawMaterial, isFilling } = req.body;

    if (!sku || !name) {
      return res.status(400).json({ error: 'SKU and Name are required.' });
    }

    // Fillings are internal stock (never sold), so they are always treated like raw materials
    const isFill = Boolean(isFilling);
    const isRaw = Boolean(isRawMaterial) || isFill;

    if (!isRaw && (unitPrice === undefined || unitPrice === null || unitPrice === '')) {
      return res.status(400).json({ error: 'Selling Unit Price is required for finished goods.' });
    }

    const initialCurrentStock = Math.round((parseFloat(currentStock || 0) || 0) * 10000) / 10000;
    const initialFreeStock = Math.round((parseFloat(freeStock || 0) || 0) * 10000) / 10000;

    const product = await prisma.product.create({
      data: {
        sku: sku.trim().toUpperCase(),
        name: name.trim(),
        category: category?.trim() || (isRaw ? 'Raw Materials' : 'General'),
        unit: unit?.trim() || (isRaw ? 'Kg' : 'Unit'),
        unitPrice: isRaw ? (unitPrice ? parseFloat(unitPrice) : 0) : parseFloat(unitPrice),
        costPrice: parseFloat(costPrice || 0),
        currentStock: initialCurrentStock,
        freeStock: initialFreeStock,
        minStockAlert: parseInt(minStockAlert || 10, 10),
        freeRatioBuy: isRaw ? 0 : (freeRatioBuy ? parseInt(freeRatioBuy, 10) : 0),
        freeRatioGet: isRaw ? 0 : (freeRatioGet ? parseInt(freeRatioGet, 10) : 0),
        discountPercent: isRaw ? 0 : clampDiscountPercent(discountPercent),
        isRawMaterial: isRaw,
        isFilling: isFill
      }
    });

    if (initialCurrentStock > 0) {
      await prisma.stockMovement.create({
        data: {
          productId: product.id,
          type: 'INBOUND',
          quantity: initialCurrentStock,
          isFreeIssue: false,
          notes: isRaw ? 'Initial raw material intake stock' : 'Initial warehouse intake stock'
        }
      });
    }

    if (initialFreeStock > 0) {
      await prisma.stockMovement.create({
        data: {
          productId: product.id,
          type: 'INBOUND',
          quantity: initialFreeStock,
          isFreeIssue: true,
          notes: 'Initial promotional free issue stock intake (Cost: Rs. 0.00)'
        }
      });
    }

    res.status(201).json(product);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update product
app.put('/api/products/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { sku, name, category, unit, unitPrice, costPrice, freeStock, minStockAlert, freeRatioBuy, freeRatioGet, discountPercent, isRawMaterial, isFilling } = req.body;
    const isFill = isFilling !== undefined ? Boolean(isFilling) : undefined;
    const isRaw = isFill ? true : (isRawMaterial !== undefined ? Boolean(isRawMaterial) : undefined);

    const updated = await prisma.product.update({
      where: { id },
      data: {
        sku: sku?.trim().toUpperCase(),
        name: name?.trim(),
        category: category?.trim(),
        unit: unit?.trim(),
        unitPrice: isRaw ? 0 : (unitPrice !== undefined ? parseFloat(unitPrice) : undefined),
        costPrice: costPrice !== undefined ? parseFloat(costPrice) : undefined,
        freeStock: freeStock !== undefined ? parseFloat(freeStock) : undefined,
        minStockAlert: minStockAlert !== undefined ? parseInt(minStockAlert, 10) : undefined,
        freeRatioBuy: isRaw ? 0 : (freeRatioBuy !== undefined ? parseInt(freeRatioBuy, 10) : undefined),
        freeRatioGet: isRaw ? 0 : (freeRatioGet !== undefined ? parseInt(freeRatioGet, 10) : undefined),
        discountPercent: isRaw ? 0 : (discountPercent !== undefined ? clampDiscountPercent(discountPercent) : undefined),
        isRawMaterial: isRaw,
        isFilling: isFill
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Inbound Stock / Adjustment (Supplier Bulk Inward / Physical Count)
app.post('/api/products/:id/stock-adjust', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { quantity, type, notes, referenceId, isFreeIssue } = req.body;
  const isFree = Boolean(isFreeIssue);

  try {
    const parsedQty = Math.round((parseFloat(quantity)) * 10000) / 10000;
    if (isNaN(parsedQty) || parsedQty === 0) {
      return res.status(400).json({ error: 'Valid non-zero quantity is required.' });
    }

    const updatedProduct = await prisma.$transaction(async (tx) => {
      const product = await tx.product.update({
        where: { id },
        data: isFree
          ? { freeStock: { increment: parsedQty } }
          : { currentStock: { increment: parsedQty } }
      });

      if (isFree && product.freeStock < 0) {
        throw new Error('Adjustment would result in negative free issue inventory.');
      } else if (!isFree && product.currentStock < 0) {
        throw new Error('Adjustment would result in negative warehouse inventory.');
      }

      await tx.stockMovement.create({
        data: {
          productId: id,
          type: type || 'INBOUND',
          quantity: parsedQty,
          isFreeIssue: isFree,
          referenceId: referenceId?.trim() || null,
          notes: notes?.trim() || (isFree ? 'Free issue stock adjustment (Cost: Rs. 0.00)' : null)
        }
      });

      return product;
    });

    res.json(updatedProduct);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Bulk CSV Stock Import (Creates new products and/or adjusts warehouse stock)
app.post('/api/products/bulk-import', async (req: Request, res: Response) => {
  try {
    const { mode = 'ADD', items } = req.body;

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Items array is required and must not be empty.' });
    }

    const importMode = mode === 'REPLACE' ? 'REPLACE' : 'ADD';

    // Preload all existing products for rapid matching
    const existingProducts = await prisma.product.findMany();
    const bySku = new Map<string, typeof existingProducts[0]>();
    const byName = new Map<string, typeof existingProducts[0]>();

    for (const p of existingProducts) {
      if (p.sku) bySku.set(p.sku.trim().toLowerCase(), p);
      if (p.name) byName.set(p.name.trim().toLowerCase(), p);
    }

    let createdCount = 0;
    let updatedCount = 0;
    const errors: { row: number; name: string; error: string }[] = [];

    await prisma.$transaction(async (tx) => {
      let counter = existingProducts.length;

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const rawName = String(item.name || '').trim();
        if (!rawName) {
          errors.push({ row: i + 1, name: 'Unknown', error: 'Product name is required.' });
          continue;
        }

        const rawSku = String(item.sku || '').trim().toUpperCase();
        const skuKey = rawSku.toLowerCase();
        const nameKey = rawName.toLowerCase();

        // Find existing match by SKU or Name
        let existing = skuKey ? bySku.get(skuKey) : undefined;
        if (!existing) {
          existing = byName.get(nameKey);
        }

        const importQty = Math.round((parseFloat(item.quantity ?? item.stockQuantity ?? 0) || 0) * 10000) / 10000;
        const freeQty = Math.round((parseFloat(item.freeStock ?? 0) || 0) * 10000) / 10000;
        const costPrice = parseFloat(item.costPrice ?? 0);
        const unitPrice = parseFloat(item.unitPrice ?? item.sellingPrice ?? 0);
        const isRaw = Boolean(item.isRawMaterial);

        if (existing) {
          // UPDATE EXISTING PRODUCT
          const oldStock = existing.currentStock;
          const newStock = importMode === 'ADD'
            ? Math.max(0, oldStock + (isNaN(importQty) ? 0 : importQty))
            : Math.max(0, isNaN(importQty) ? 0 : importQty);

          const oldFree = existing.freeStock || 0;
          const newFree = importMode === 'ADD'
            ? Math.max(0, oldFree + (isNaN(freeQty) ? 0 : freeQty))
            : Math.max(0, isNaN(freeQty) ? 0 : freeQty);

          const updateData: any = {
            currentStock: newStock,
            freeStock: newFree
          };

          if (!isNaN(costPrice) && costPrice > 0) updateData.costPrice = costPrice;
          if (!isNaN(unitPrice) && unitPrice > 0) updateData.unitPrice = unitPrice;
          if (item.category && String(item.category).trim()) updateData.category = String(item.category).trim();
          if (item.unit && String(item.unit).trim()) updateData.unit = String(item.unit).trim();
          if (item.minStockAlert !== undefined && !isNaN(parseInt(item.minStockAlert, 10))) {
            updateData.minStockAlert = parseInt(item.minStockAlert, 10);
          }

          const updated = await tx.product.update({
            where: { id: existing.id },
            data: updateData
          });

          // Stock movement record
          const deltaPaid = newStock - oldStock;
          if (deltaPaid !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: existing.id,
                type: deltaPaid > 0 ? 'INBOUND' : 'ADJUSTMENT',
                quantity: deltaPaid,
                isFreeIssue: false,
                notes: `CSV Bulk Stock Import (${importMode === 'ADD' ? 'Added +' + importQty : 'Set to ' + newStock})`
              }
            });
          }

          const deltaFree = newFree - oldFree;
          if (deltaFree !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: existing.id,
                type: deltaFree > 0 ? 'INBOUND' : 'ADJUSTMENT',
                quantity: deltaFree,
                isFreeIssue: true,
                notes: `CSV Bulk Free Stock Import (${importMode === 'ADD' ? 'Added +' + freeQty : 'Set to ' + newFree})`
              }
            });
          }

          // Update memory lookup
          bySku.set(updated.sku.toLowerCase(), updated);
          byName.set(updated.name.toLowerCase(), updated);
          updatedCount++;
        } else {
          // CREATE NEW PRODUCT
          counter++;
          const finalSku = rawSku || `SKU-${counter.toString().padStart(4, '0')}`;
          const initialStock = Math.max(0, isNaN(importQty) ? 0 : importQty);
          const initialFree = Math.max(0, isNaN(freeQty) ? 0 : freeQty);

          const created = await tx.product.create({
            data: {
              sku: finalSku,
              name: rawName,
              category: String(item.category || '').trim() || (isRaw ? 'Raw Materials' : 'General'),
              unit: String(item.unit || '').trim() || (isRaw ? 'Kg' : 'Unit'),
              costPrice: isNaN(costPrice) ? 0 : costPrice,
              unitPrice: isRaw ? 0 : (isNaN(unitPrice) ? 0 : unitPrice),
              currentStock: initialStock,
              freeStock: initialFree,
              minStockAlert: item.minStockAlert ? parseInt(item.minStockAlert, 10) : 10,
              isRawMaterial: isRaw
            }
          });

          if (initialStock > 0) {
            await tx.stockMovement.create({
              data: {
                productId: created.id,
                type: 'INBOUND',
                quantity: initialStock,
                isFreeIssue: false,
                notes: 'Initial warehouse intake stock from CSV bulk import'
              }
            });
          }

          if (initialFree > 0) {
            await tx.stockMovement.create({
              data: {
                productId: created.id,
                type: 'INBOUND',
                quantity: initialFree,
                isFreeIssue: true,
                notes: 'Initial promotional free stock from CSV bulk import'
              }
            });
          }

          bySku.set(created.sku.toLowerCase(), created);
          byName.set(created.name.toLowerCase(), created);
          createdCount++;
        }
      }
    });

    return res.json({
      success: true,
      mode: importMode,
      createdCount,
      updatedCount,
      totalProcessed: createdCount + updatedCount,
      errors
    });
  } catch (error: any) {
    console.error('Bulk import error:', error);
    res.status(500).json({ error: error.message || 'Failed to complete bulk import' });
  }
});

// Delete product
app.delete('/api/products/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ message: 'Product already removed or does not exist.' });
    }

    const orderItemsCount = await prisma.orderItem.count({ where: { productId: id } });
    if (orderItemsCount > 0) {
      return res.status(400).json({ error: 'Cannot delete product with existing order history.' });
    }

    await prisma.product.delete({ where: { id } });
    res.json({ message: 'Product deleted successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ message: 'Product already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 1.5. SUPPLIERS & PROCUREMENT (WAREHOUSE INBOUND STOCK)
// ========================================================

// List all suppliers
app.get('/api/suppliers', async (req: Request, res: Response) => {
  try {
    const { search } = req.query;
    const where: any = {};
    if (search && typeof search === 'string') {
      where.OR = [
        { name: textMatch(search) },
        { code: textMatch(search) },
        { contactPerson: textMatch(search) },
        { phone: textMatch(search) }
      ];
    }

    const suppliers = await prisma.supplier.findMany({
      where,
      include: {
        _count: {
          select: { products: true, purchaseOrders: true }
        }
      },
      orderBy: { name: 'asc' }
    });
    res.json(suppliers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single supplier with products & past purchase orders
app.get('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const supplier = await prisma.supplier.findUniqueOrThrow({
      where: { id },
      include: {
        products: true,
        purchaseOrders: {
          include: {
            items: { include: { product: true } }
          },
          orderBy: { date: 'desc' },
          take: 25
        }
      }
    });
    res.json(supplier);
  } catch (error: any) {
    res.status(404).json({ error: 'Supplier not found.' });
  }
});

// Create supplier
app.post('/api/suppliers', async (req: Request, res: Response) => {
  try {
    const { code, name, contactPerson, phone, email, address, city, paymentTerms } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: 'Supplier name and contact phone are required.' });
    }

    let supplierCode = code?.trim()?.toUpperCase();
    if (!supplierCode) {
      const count = await prisma.supplier.count();
      supplierCode = `SUP-${String(count + 1).padStart(3, '0')}`;
    }

    const supplier = await prisma.supplier.create({
      data: {
        code: supplierCode,
        name: name.trim(),
        contactPerson: contactPerson?.trim() || null,
        phone: phone.trim(),
        email: email?.trim() || null,
        address: address?.trim() || null,
        city: city?.trim() || 'Colombo',
        paymentTerms: paymentTerms?.trim() || 'NET 30',
        outstandingBalance: 0.0
      }
    });

    res.json(supplier);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update supplier
app.put('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, contactPerson, phone, email, address, city, paymentTerms } = req.body;

    const updated = await prisma.supplier.update({
      where: { id },
      data: {
        name: name?.trim(),
        contactPerson: contactPerson?.trim() || null,
        phone: phone?.trim(),
        email: email?.trim() || null,
        address: address?.trim() || null,
        city: city?.trim(),
        paymentTerms: paymentTerms?.trim()
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Record supplier payment (settles outstanding balance owed)
app.post('/api/suppliers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { amount } = req.body;
    const payAmount = parseFloat(amount);

    if (isNaN(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: 'Valid positive payment amount required.' });
    }

    const supplier = await prisma.supplier.findUniqueOrThrow({ where: { id } });
    const updated = await prisma.supplier.update({
      where: { id },
      data: {
        outstandingBalance: { decrement: payAmount }
      }
    });

    res.json({
      message: `Payment of ${payAmount} recorded for ${supplier.name}.`,
      supplier: updated
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete supplier
app.delete('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.supplier.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ message: 'Supplier already removed or does not exist.' });
    }

    const poCount = await prisma.purchaseOrder.count({ where: { supplierId: id } });
    if (poCount > 0) {
      return res.status(400).json({ error: 'Cannot delete supplier with linked purchase orders.' });
    }

    // Unlink any products referencing this supplier before deletion
    await prisma.product.updateMany({
      where: { supplierId: id },
      data: { supplierId: null }
    });

    await prisma.supplier.delete({ where: { id } });
    res.json({ message: 'Supplier deleted successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ message: 'Supplier already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// List Inbound Goods Receipts / Purchase Orders
app.get('/api/purchase-orders', async (req: Request, res: Response) => {
  try {
    const { supplierId, from, to } = req.query;
    const where: any = {};

    if (supplierId && typeof supplierId === 'string' && supplierId !== 'ALL') {
      where.supplierId = supplierId;
    }
    if (from || to) {
      where.date = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const orders = await prisma.purchaseOrder.findMany({
      where,
      include: {
        supplier: true,
        items: {
          include: { product: true }
        }
      },
      orderBy: { date: 'desc' }
    });

    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create Inbound Goods Received Note (GRN) - DIRECTLY WIRED WITH WAREHOUSE STOCK
app.post('/api/purchase-orders', async (req: Request, res: Response) => {
  try {
    const {
      supplierId,
      supplierInvoiceNumber,
      date,
      paymentStatus,
      paymentMethod,
      paidAmount,
      notes,
      items
    } = req.body;

    if (!supplierId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Supplier and at least one received item are required.' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: supplierId } });

      let subtotal = 0;
      const validItems = [];

      for (const item of items) {
        const qty = Math.round((parseFloat(item.quantity) || 0) * 10000) / 10000;
        const freeQty = Math.round((parseFloat(item.freeQuantity) || 0) * 10000) / 10000;
        const cost = parseFloat(item.costPrice);

        if (qty <= 0 && freeQty <= 0) continue;
        if (isNaN(cost) || cost < 0) continue;

        // Line total strictly charges for purchased units. Free issue units have Cost = Rs. 0.00
        const lineTotal = qty * cost;
        subtotal += lineTotal;

        validItems.push({
          productId: item.productId,
          quantity: qty,
          freeQuantity: freeQty,
          costPrice: cost,
          lineTotal
        });
      }

      if (validItems.length === 0) {
        throw new Error('Please specify valid product quantities and unit costs.');
      }

      const totalAmount = subtotal;
      const actualPaid = parseFloat(paidAmount !== undefined ? paidAmount : (paymentStatus === 'PAID' ? totalAmount : 0)) || 0;
      const actualPaymentStatus = paymentStatus || (actualPaid >= totalAmount ? 'PAID' : actualPaid > 0 ? 'PARTIAL' : 'UNPAID');

      // Auto-generate PO / GRN number
      const dateStr = localYmd(new Date()).replace(/-/g, '');
      const countToday = await tx.purchaseOrder.count({
        where: {
          createdAt: {
            gte: new Date(new Date().setHours(0, 0, 0, 0))
          }
        }
      });
      const orderNumber = `GRN-${dateStr}-${String(countToday + 1).padStart(4, '0')}`;

      // 1. Create Purchase Order / GRN
      const createdPO = await tx.purchaseOrder.create({
        data: {
          orderNumber,
          supplierInvoiceNumber: supplierInvoiceNumber?.trim() || null,
          supplierId,
          status: 'RECEIVED',
          paymentStatus: actualPaymentStatus,
          paymentMethod: paymentMethod || 'BANK_TRANSFER',
          date: date ? new Date(date) : new Date(),
          subtotal,
          taxAmount: 0.0,
          totalAmount,
          paidAmount: actualPaid,
          notes: notes?.trim() || null,
          receivedAt: new Date(),
          items: {
            create: validItems
          }
        },
        include: {
          supplier: true,
          items: { include: { product: true } }
        }
      });

      // 2. WIRE WITH WAREHOUSE STOCK FOR EACH ITEM:
      for (const item of validItems) {
        // Increment warehouse central paid stock & free issue stock, update cost price
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: { increment: item.quantity },
            freeStock: { increment: item.freeQuantity },
            costPrice: item.costPrice,
            supplierId: supplier.id
          }
        });

        // Record Inbound Regular Stock Movement
        if (item.quantity > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'INBOUND',
              quantity: item.quantity,
              isFreeIssue: false,
              referenceId: createdPO.orderNumber,
              notes: `Inbound GRN from ${supplier.name}${supplierInvoiceNumber ? ` (Inv #${supplierInvoiceNumber})` : ''}`
            }
          });
        }

        // Record Inbound Free Issue Movement (Cost: Rs. 0.00)
        if (item.freeQuantity > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'INBOUND',
              quantity: item.freeQuantity,
              isFreeIssue: true,
              referenceId: createdPO.orderNumber,
              notes: `Supplier promotional free issue from ${supplier.name} (Cost: Rs. 0.00)`
            }
          });
        }
      }

      // 3. If unpaid balance, update supplier outstanding payable balance
      const unpaidBalance = totalAmount - actualPaid;
      if (unpaidBalance > 0) {
        await tx.supplier.update({
          where: { id: supplier.id },
          data: {
            outstandingBalance: { increment: unpaidBalance }
          }
        });
      }

      return createdPO;
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 2. ROUTES & FLEET (3 LORRIES ON 3 ROUTES)
// ========================================================

// List routes
app.get('/api/routes', async (_req: Request, res: Response) => {
  try {
    const routes = await prisma.route.findMany({
      include: {
        lorries: true,
        _count: { select: { customers: true, orders: true } }
      },
      orderBy: { code: 'asc' }
    });
    res.json(routes);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create/Update Route
app.post('/api/routes', async (req: Request, res: Response) => {
  try {
    const { code, name, description } = req.body;
    if (!code || !name) {
      return res.status(400).json({ error: 'Route code and name are required.' });
    }

    const route = await prisma.route.upsert({
      where: { code: code.trim().toUpperCase() },
      update: { name: name.trim(), description: description?.trim() },
      create: {
        code: code.trim().toUpperCase(),
        name: name.trim(),
        description: description?.trim()
      }
    });
    res.json(route);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// List 3 Lorries with real-time floating stock & active morning loading
app.get('/api/lorries', async (_req: Request, res: Response) => {
  try {
    const lorries = await prisma.lorry.findMany({
      include: {
        route: true,
        lorryStocks: {
          include: { product: true }
        },
        loadings: {
          orderBy: { date: 'desc' },
          take: 1,
          include: {
            items: { include: { product: true } }
          }
        }
      },
      orderBy: { vehicleNumber: 'asc' }
    });
    res.json(lorries);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single lorry details
app.get('/api/lorries/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const lorry = await prisma.lorry.findUniqueOrThrow({
      where: { id },
      include: {
        route: true,
        lorryStocks: {
          include: { product: true }
        },
        loadings: {
          orderBy: { date: 'desc' },
          take: 5,
          include: {
            items: { include: { product: true } }
          }
        }
      }
    });
    res.json(lorry);
  } catch (error: any) {
    res.status(404).json({ error: 'Lorry not found' });
  }
});

// Create a new Lorry
app.post('/api/lorries', async (req: Request, res: Response) => {
  try {
    const { vehicleNumber, driverName, driverPhone, routeId, status } = req.body;
    if (!vehicleNumber || !driverName) {
      return res.status(400).json({ error: 'Vehicle number and Driver name are required.' });
    }

    const lorry = await prisma.lorry.create({
      data: {
        vehicleNumber: vehicleNumber.trim().toUpperCase(),
        driverName: driverName.trim(),
        driverPhone: driverPhone?.trim() || null,
        routeId: routeId || null,
        status: status || 'ACTIVE'
      },
      include: { route: true }
    });

    await syncFleetAndRepsToEmployees();

    res.json(lorry);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update Lorry details (driver name, vehicle plate number, route, phone, status)
app.put('/api/lorries/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { vehicleNumber, driverName, driverPhone, routeId, status } = req.body;

    const data: any = {};
    if (vehicleNumber !== undefined && vehicleNumber.trim() !== '') {
      data.vehicleNumber = vehicleNumber.trim().toUpperCase();
    }
    if (driverName !== undefined && driverName.trim() !== '') {
      data.driverName = driverName.trim();
    }
    if (driverPhone !== undefined) {
      data.driverPhone = driverPhone.trim();
    }
    if (routeId !== undefined) {
      data.routeId = routeId || null;
    }
    if (status !== undefined) {
      data.status = status;
    }

    const updated = await prisma.lorry.update({
      where: { id },
      data,
      include: {
        route: true,
        lorryStocks: { include: { product: true } }
      }
    });

    await syncFleetAndRepsToEmployees();

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 3. MORNING LORRY LOADING (WAREHOUSE -> LORRY TRANSFER)
// ========================================================
// Every morning, items are loaded from warehouse into the lorry.
// Warehouse stock is reduced immediately.
app.post('/api/lorries/:id/load', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { items, notes } = req.body;
  // items: [{ productId: string, quantity: number }]

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one item is required for morning lorry loading.' });
  }

  try {
    const loadingSession = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      // One gate pass per trip: if the lorry already has an open gate pass (not settled yet),
      // this loading is added to it as a top-up instead of opening a new sheet.
      let openLoading = await tx.lorryLoading.findFirst({
        where: { lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        orderBy: { date: 'desc' },
        include: { items: true }
      });
      // A sheet left open from before the lorry's last settlement is stale (that settlement already
      // emptied the lorry), so it is not topped up; a new gate pass is opened instead.
      if (openLoading) {
        const lastSettled = await tx.lorryLoading.findFirst({
          where: { lorryId, status: 'SETTLED', date: { gt: openLoading.date } }, select: { id: true }
        });
        if (lastSettled) openLoading = null;
      }

      // Check warehouse stock availability (the same product may be on more than one row)
      const wanted = new Map<string, { qty: number; freeQty: number }>();
      for (const item of items) {
        const qty = parseQty(item.quantity);
        const freeQty = parseQty(item.freeQuantity);
        if (qty <= 0 && freeQty <= 0) continue;
        const w = wanted.get(item.productId) || { qty: 0, freeQty: 0 };
        w.qty = roundQty(w.qty + qty);
        w.freeQty = roundQty(w.freeQty + freeQty);
        wanted.set(item.productId, w);
      }
      if (wanted.size === 0) throw new Error('Enter a quantity for at least one item.');
      for (const [productId, w] of wanted) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: productId } });
        assertQtyAllowed(product, w.qty, w.freeQty);
        if (w.qty > 0 && product.currentStock + QTY_EPS < w.qty) {
          throw new Error(`Insufficient warehouse regular stock for "${product.name}". Available: ${product.currentStock} ${product.unit}, requested: ${w.qty}`);
        }
        if (w.freeQty > 0 && product.freeStock + QTY_EPS < w.freeQty) {
          throw new Error(`Insufficient warehouse free issue stock for "${product.name}". Available: ${product.freeStock} ${product.unit}, requested: ${w.freeQty}`);
        }
      }

      let sheet: { id: string; loadingNumber: string; notes: string | null };
      if (openLoading) {
        sheet = openLoading;
      } else {
        sheet = await tx.lorryLoading.create({
          data: {
            loadingNumber: await nextGatePassNumber(tx),
            lorryId,
            routeId: lorry.routeId,
            status: 'LOADED',
            notes: notes?.trim() || `Morning dispatch for route ${lorry.route?.name || 'Assigned Route'}`
          }
        });
      }
      const loadingNumber = sheet.loadingNumber;
      const topUp = !!openLoading;

      let addedUnits = 0;
      for (const [productId, w] of wanted) {
        const qty = w.qty;
        const freeQty = w.freeQty;
        addedUnits += qty + freeQty;

        // 1. Deduct Warehouse Stock
        await tx.product.update({
          where: { id: productId },
          data: {
            currentStock: qty > 0 ? { decrement: qty } : undefined,
            freeStock: freeQty > 0 ? { decrement: freeQty } : undefined
          }
        });

        // 2. Record Warehouse Outward Movement (all loads of the trip carry the same gate pass number)
        const what = topUp ? 'Top-up loaded' : 'Loaded';
        if (qty > 0) {
          await tx.stockMovement.create({
            data: { productId, type: 'LORRY_LOAD', quantity: -qty, isFreeIssue: false, referenceId: loadingNumber,
              notes: `${what} into Lorry ${lorry.vehicleNumber} (${lorry.driverName})` }
          });
        }
        if (freeQty > 0) {
          await tx.stockMovement.create({
            data: { productId, type: 'LORRY_LOAD', quantity: -freeQty, isFreeIssue: true, referenceId: loadingNumber,
              notes: `Free issue stock ${what.toLowerCase()} into Lorry ${lorry.vehicleNumber} (${lorry.driverName})` }
          });
        }

        // 3. Increment Lorry Floating Stock
        await tx.lorryStock.upsert({
          where: { lorryId_productId: { lorryId, productId } },
          update: { quantity: { increment: qty }, freeQuantity: { increment: freeQty } },
          create: { lorryId, productId, quantity: qty, freeQuantity: freeQty }
        });

        // 4. Gate pass line: add to the product's line, or start one
        const line = openLoading?.items.find(i => i.productId === productId);
        if (line) {
          await tx.lorryLoadingItem.update({
            where: { id: line.id },
            data: { loadedQty: { increment: qty }, loadedFreeQty: { increment: freeQty } }
          });
        } else {
          await tx.lorryLoadingItem.create({
            data: { loadingId: sheet.id, productId, loadedQty: qty, loadedFreeQty: freeQty, soldQty: 0, freeQty: 0, returnedQty: 0, returnedFreeQty: 0, discrepancyQty: 0 }
          });
        }
      }

      await roundQtyNoise(tx);
      const stamp = new Date().toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
      const updatedSheet = await tx.lorryLoading.update({
        where: { id: sheet.id },
        data: {
          totalLoadedItems: { increment: roundQty(addedUnits) },
          ...(topUp
            ? { notes: [sheet.notes, `[Top-up ${stamp}: ${roundQty(addedUnits)} units${notes?.trim() ? ` - ${notes.trim()}` : ''}]`].filter(Boolean).join('\n') }
            : {})
        },
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        }
      });
      return { ...updatedSheet, toppedUp: topUp, addedUnits: roundQty(addedUnits) };
    });

    res.status(201).json(loadingSession);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Unload (loading correction): items loaded by mistake go from the lorry back to the warehouse and come off
// the open gate pass, as if they had never been loaded. Only what was loaded on this gate pass and is still
// on the lorry can be unloaded (sold units stay; stock carried over from a cash-only settlement is counted at
// the next full settlement).
app.post('/api/lorries/:id/unload', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { items, notes } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'Choose at least one item to unload.' });
  }
  try {
    const result = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({ where: { id: lorryId } });
      let open = await tx.lorryLoading.findFirst({
        where: { lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        orderBy: { date: 'desc' },
        include: { items: { include: { product: true } } }
      });
      if (open) {
        const settledLater = await tx.lorryLoading.findFirst({ where: { lorryId, status: 'SETTLED', date: { gt: open.date } }, select: { id: true } });
        if (settledLater) open = null;
      }
      if (!open) throw new Error(`Lorry ${lorry.vehicleNumber} has no open gate pass to unload from.`);

      const wanted = new Map<string, { qty: number; freeQty: number }>();
      for (const item of items) {
        const qty = parseQty(item?.quantity);
        const freeQty = parseQty(item?.freeQuantity);
        if (qty < 0 || freeQty < 0) throw new Error('Quantities cannot be negative.');
        if (qty <= 0 && freeQty <= 0) continue;
        const w = wanted.get(item.productId) || { qty: 0, freeQty: 0 };
        w.qty = roundQty(w.qty + qty);
        w.freeQty = roundQty(w.freeQty + freeQty);
        wanted.set(item.productId, w);
      }
      if (wanted.size === 0) throw new Error('Enter a quantity to unload for at least one item.');

      let unloaded = 0;
      const summary: string[] = [];
      for (const [productId, w] of wanted) {
        const line = open.items.find(i => i.productId === productId);
        if (!line) throw new Error('That item is not on this gate pass.');
        const product = line.product;
        assertQtyAllowed(product, w.qty, w.freeQty);
        const onLorry = await tx.lorryStock.findUnique({ where: { lorryId_productId: { lorryId, productId } } });
        const maxQty = roundQty(Math.max(0, Math.min(onLorry?.quantity || 0, line.loadedQty || 0)));
        const maxFree = roundQty(Math.max(0, Math.min(onLorry?.freeQuantity || 0, line.loadedFreeQty || 0)));
        if (w.qty > maxQty + QTY_EPS) throw new Error(`Only ${maxQty} ${product.unit} of "${product.name}" can be unloaded (loaded on this gate pass and still on the lorry).`);
        if (w.freeQty > maxFree + QTY_EPS) throw new Error(`Only ${maxFree} free ${product.unit} of "${product.name}" can be unloaded.`);

        // Lorry -> warehouse
        await tx.lorryStock.update({
          where: { lorryId_productId: { lorryId, productId } },
          data: { quantity: { decrement: w.qty }, freeQuantity: { decrement: w.freeQty } }
        });
        await tx.product.update({
          where: { id: productId },
          data: { currentStock: w.qty > 0 ? { increment: w.qty } : undefined, freeStock: w.freeQty > 0 ? { increment: w.freeQty } : undefined }
        });
        for (const [q, isFree] of [[w.qty, false], [w.freeQty, true]] as Array<[number, boolean]>) {
          if (q <= 0) continue;
          await tx.stockMovement.create({
            data: { productId, type: 'LORRY_RETURN', quantity: q, isFreeIssue: isFree, referenceId: open.loadingNumber,
              notes: `${isFree ? 'Free issue stock unloaded' : 'Unloaded'} from Lorry ${lorry.vehicleNumber} (loading correction)${notes?.trim() ? `: ${notes.trim()}` : ''}` }
          });
        }

        // Gate pass line: as if it was never loaded; a line left with nothing on it is removed
        const left = {
          loadedQty: roundQty((line.loadedQty || 0) - w.qty),
          loadedFreeQty: roundQty((line.loadedFreeQty || 0) - w.freeQty)
        };
        const empty = left.loadedQty <= QTY_EPS && left.loadedFreeQty <= QTY_EPS &&
          lineNetLoaded({ ...line, ...left }) <= QTY_EPS && !(line.soldQty || 0) && !(line.freeQty || 0) &&
          !(line.returnedQty || 0) && !(line.returnedFreeQty || 0);
        if (empty) await tx.lorryLoadingItem.delete({ where: { id: line.id } });
        else await tx.lorryLoadingItem.update({ where: { id: line.id }, data: left });

        unloaded += w.qty + w.freeQty;
        summary.push(`${product.name} ${roundQty(w.qty)}${w.freeQty ? ` +${roundQty(w.freeQty)} free` : ''}`);
      }

      await roundQtyNoise(tx);
      const stamp = new Date().toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
      const updated = await tx.lorryLoading.update({
        where: { id: open.id },
        data: {
          totalLoadedItems: roundQty(Math.max(0, (open.totalLoadedItems || 0) - unloaded)),
          notes: [open.notes, `[Unloaded ${stamp}: ${summary.join(', ')}${notes?.trim() ? ` - ${notes.trim()}` : ''}]`].filter(Boolean).join('\n')
        },
        include: { lorry: { include: { route: true } }, items: { include: { product: true } } }
      });
      return { ...updated, unloadedUnits: roundQty(unloaded) };
    });
    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Record an on-route inter-lorry stock exchange (V2V Transfer)
app.post('/api/lorries/transfers', async (req: Request, res: Response) => {
  const { paperSlipNumber, fromLorryId, toLorryId, notes, transferredBy, items } = req.body;

  if (!fromLorryId || !toLorryId) {
    return res.status(400).json({ error: 'Source lorry and destination lorry are required.' });
  }

  if (fromLorryId === toLorryId) {
    return res.status(400).json({ error: 'Cannot transfer stock to the same lorry.' });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one product item is required for inter-lorry exchange.' });
  }

  try {
    const transferResult = await prisma.$transaction(async (tx) => {
      const fromLorry = await tx.lorry.findUniqueOrThrow({
        where: { id: fromLorryId },
        include: { route: true }
      });

      const toLorry = await tx.lorry.findUniqueOrThrow({
        where: { id: toLorryId },
        include: { route: true }
      });

      // Find active loadings if any
      const fromLoading = await tx.lorryLoading.findFirst({
        where: { lorryId: fromLorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        orderBy: { date: 'desc' },
        include: { items: true }
      });

      const toLoading = await tx.lorryLoading.findFirst({
        where: { lorryId: toLorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        orderBy: { date: 'desc' },
        include: { items: true }
      });

      // Validate floating stock availability on source lorry
      for (const item of items) {
        const qty = parseQty(item.quantity);
        const freeQty = parseQty(item.freeQuantity);
        if (qty <= 0 && freeQty <= 0) continue;

        const currentLorryStock = await tx.lorryStock.findUnique({
          where: {
            lorryId_productId: {
              lorryId: fromLorryId,
              productId: item.productId
            }
          },
          include: { product: true }
        });

        const prodName = currentLorryStock?.product?.name || 'Selected product';
        if (currentLorryStock?.product) assertQtyAllowed(currentLorryStock.product, qty, freeQty);
        const availRegular = currentLorryStock?.quantity || 0;
        const availFree = currentLorryStock?.freeQuantity || 0;

        if (qty > 0 && availRegular + QTY_EPS < qty) {
          throw new Error(`Insufficient regular stock on ${fromLorry.vehicleNumber} for "${prodName}". Available: ${availRegular}, requested to transfer: ${qty}`);
        }

        if (freeQty > 0 && availFree + QTY_EPS < freeQty) {
          throw new Error(`Insufficient free issue stock on ${fromLorry.vehicleNumber} for "${prodName}". Available: ${availFree}, requested to transfer: ${freeQty}`);
        }
      }

      // Generate Transfer Voucher Number (e.g. TRF-20261119-001)
      const todayStr = localYmd(new Date()).replace(/-/g, '');
      const countToday = await tx.lorryTransfer.count({
        where: {
          createdAt: {
            gte: new Date(new Date().setHours(0, 0, 0, 0))
          }
        }
      });
      const transferNumber = `TRF-${todayStr}-${(countToday + 1).toString().padStart(3, '0')}`;

      // Create LorryTransfer record
      const transferRecord = await tx.lorryTransfer.create({
        data: {
          transferNumber,
          paperSlipNumber: paperSlipNumber?.trim() || null,
          fromLorryId,
          toLorryId,
          fromLoadingId: fromLoading?.id || null,
          toLoadingId: toLoading?.id || null,
          notes: notes?.trim() || null,
          transferredBy: transferredBy?.trim() || 'Admin'
        }
      });

      // Process items
      for (const item of items) {
        const qty = parseQty(item.quantity);
        const freeQty = parseQty(item.freeQuantity);
        if (qty <= 0 && freeQty <= 0) continue;

        // 1. Create transfer line item
        await tx.lorryTransferItem.create({
          data: {
            transferId: transferRecord.id,
            productId: item.productId,
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // 2. Decrement source lorry floating stock
        await tx.lorryStock.update({
          where: {
            lorryId_productId: {
              lorryId: fromLorryId,
              productId: item.productId
            }
          },
          data: {
            quantity: qty > 0 ? { decrement: qty } : undefined,
            freeQuantity: freeQty > 0 ? { decrement: freeQty } : undefined
          }
        });

        // 3. Increment destination lorry floating stock
        await tx.lorryStock.upsert({
          where: {
            lorryId_productId: {
              lorryId: toLorryId,
              productId: item.productId
            }
          },
          update: {
            quantity: qty > 0 ? { increment: qty } : undefined,
            freeQuantity: freeQty > 0 ? { increment: freeQty } : undefined
          },
          create: {
            lorryId: toLorryId,
            productId: item.productId,
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // 4. Update source lorry active loading sheet (if exists)
        if (fromLoading) {
          const fromItemLine = fromLoading.items.find(i => i.productId === item.productId);
          if (fromItemLine) {
            await tx.lorryLoadingItem.update({
              where: { id: fromItemLine.id },
              data: {
                transferredOutQty: { increment: qty },
                transferredOutFreeQty: { increment: freeQty }
              }
            });
          }
        }

        // 5. Update destination lorry active loading sheet (if exists)
        if (toLoading) {
          const toItemLine = toLoading.items.find(i => i.productId === item.productId);
          if (toItemLine) {
            await tx.lorryLoadingItem.update({
              where: { id: toItemLine.id },
              data: {
                transferredInQty: { increment: qty },
                transferredInFreeQty: { increment: freeQty }
              }
            });
          } else {
            // Product was not loaded in morning dispatch for Lorry B; create item line
            await tx.lorryLoadingItem.create({
              data: {
                loadingId: toLoading.id,
                productId: item.productId,
                loadedQty: 0,
                loadedFreeQty: 0,
                transferredInQty: qty,
                transferredInFreeQty: freeQty,
                soldQty: 0,
                freeQty: 0,
                returnedQty: 0,
                returnedFreeQty: 0,
                discrepancyQty: 0
              }
            });
          }
        }

        // 6. Record StockMovement entries for full auditability
        const slipRef = paperSlipNumber ? `(Paper Slip: ${paperSlipNumber})` : `(Voucher: ${transferNumber})`;
        if (qty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: -qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Transferred ${qty} to ${toLorry.vehicleNumber} ${slipRef}`
            }
          });
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Received ${qty} from ${fromLorry.vehicleNumber} ${slipRef}`
            }
          });
        }
        if (freeQty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: -freeQty,
              isFreeIssue: true,
              referenceId: transferNumber,
              notes: `Free promo stock transferred to ${toLorry.vehicleNumber} ${slipRef}`
            }
          });
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: freeQty,
              isFreeIssue: true,
              referenceId: transferNumber,
              notes: `Free promo stock received from ${fromLorry.vehicleNumber} ${slipRef}`
            }
          });
        }
      }

      await roundQtyNoise(tx);
      return await tx.lorryTransfer.findUnique({
        where: { id: transferRecord.id },
        include: {
          fromLorry: { include: { route: true } },
          toLorry: { include: { route: true } },
          items: { include: { product: true } }
        }
      });
    });

    res.status(201).json(transferResult);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// List past inter-lorry transfers
app.get('/api/lorries/transfers', async (req: Request, res: Response) => {
  try {
    const { date, lorryId, limit } = req.query;
    const where: any = {};

    if (date && typeof date === 'string') {
      const targetDate = new Date(date);
      const startOfDay = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 0, 0, 0, 0);
      const endOfDay = new Date(targetDate.getFullYear(), targetDate.getMonth(), targetDate.getDate(), 23, 59, 59, 999);
      where.createdAt = { gte: startOfDay, lte: endOfDay };
    }

    if (lorryId && typeof lorryId === 'string') {
      where.OR = [
        { fromLorryId: lorryId },
        { toLorryId: lorryId }
      ];
    }

    const transfers = await prisma.lorryTransfer.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : (date ? undefined : 200),
      include: {
        fromLorry: { include: { route: true } },
        toLorry: { include: { route: true } },
        items: { include: { product: true } }
      }
    });

    res.json(transfers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get current active loading sheet for a lorry
app.get('/api/lorries/:id/current-loading', async (req: Request, res: Response) => {
  try {
    const { id: lorryId } = req.params;
    const activeLoading = await prisma.lorryLoading.findFirst({
      where: {
        lorryId,
        status: { in: ['LOADED', 'IN_TRANSIT'] }
      },
      orderBy: { date: 'desc' },
      include: {
        lorry: { include: { route: true } },
        items: { include: { product: true } },
        expenses: true
      }
    });

    if (activeLoading) {
      const [customerReturns, routeCollections] = await Promise.all([
        prisma.orderReturn.findMany({
          where: {
            order: {
              lorryId,
              createdAt: { gte: activeLoading.date },
              status: { not: 'CANCELLED' }
            }
          },
          include: {
            product: true,
            order: { include: { customer: true } }
          },
          orderBy: { createdAt: 'desc' }
        }),
        prisma.customerPayment.findMany({
          where: {
            lorryId,
            createdAt: { gte: activeLoading.date }
          },
          include: { customer: true, allocations: { select: { amount: true, order: { select: { paymentMethod: true, createdAt: true } } } } },
          orderBy: { createdAt: 'desc' }
        })
      ]);
      const routeCollectionsFlagged = routeCollections.map(p => ({ ...p, billCheque: isBillTimeCheque(p) }));

      // Show figures rebuilt from the real bills, not the stored running counters
      const live = await computeLoadingTotals(prisma, activeLoading.id);
      const { perProduct, ...liveTotals } = live || ({ perProduct: new Map() } as any);
      return res.json({
        ...activeLoading,
        ...liveTotals,
        items: activeLoading.items.map(li => {
          const p = perProduct.get(li.productId);
          return p ? { ...li, soldQty: roundQty(p.sold), freeQty: roundQty(p.free) } : { ...li, soldQty: 0, freeQty: 0 };
        }),
        customerReturns,
        routeCollections: routeCollectionsFlagged
      });
    }

    res.json(null);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 4. EVENING OFFICE BILL ENTRY (DRIVER PAPER BILLS -> SYSTEM)
// ========================================================
// Office manager receives physical bills from driver and enters them.
// Stock is deducted from the LORRY's floating stock (not warehouse).
app.post('/api/lorries/:id/bills', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const {
    routeId: requestedRouteId, // Route the rep selected on the mobile app (optional)
    repId: requestedRepId, // Logged-in rep (User) making the bill (optional)
    orderNumber: clientOrderNumber,
    clientRef: rawClientRef, // Hidden unique id of this bill from the phone (duplicate check on re-send)
    paperBillNumber,
    customerId,
    items,
    returnItems,
    paymentMethod, // CASH, PARTIAL, CREDIT, CHEQUE
    cashReceived,
    notes,
    chequeNumber,
    bankName,
    chequeDate,
    settlePreviousBills // optional array: [{ orderId: string, amount: number, paymentMethod?: string }]
  } = req.body;

  if (!customerId || ((!Array.isArray(items) || items.length === 0) && (!Array.isArray(returnItems) || returnItems.length === 0))) {
    return res.status(400).json({ error: 'Customer and at least one bill item or return item are required.' });
  }

  // Idempotency: if offline-synced bill with clientOrderNumber already exists, return it without re-deducting stock
  const billClientRef = typeof rawClientRef === 'string' && rawClientRef.trim() ? rawClientRef.trim().slice(0, 64) : null;

  try {
    // Idempotency check for offline-synced bills with client-generated unique orderNumber
    const trimmedClientOrderNumber = typeof clientOrderNumber === 'string' && clientOrderNumber.trim() ? clientOrderNumber.trim() : null;
    const existingOrder = await findAlreadySavedBill(billClientRef, trimmedClientOrderNumber);
    if (existingOrder) {
      return res.status(200).json(existingOrder);
    }
    const orderResult = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });

      // Route selected by the rep on the mobile app (ignored if it no longer exists)
      let billRouteId: string | null = null;
      if (typeof requestedRouteId === 'string' && requestedRouteId.trim()) {
        const selectedRoute = await tx.route.findUnique({ where: { id: requestedRouteId.trim() } });
        if (selectedRoute) billRouteId = selectedRoute.id;
      }

      // Rep making this bill: the logged-in rep, else the single rep assigned to this lorry
      let billRepId: string | null = null;
      if (typeof requestedRepId === 'string' && requestedRepId.trim()) {
        const repUser = await tx.user.findUnique({ where: { id: requestedRepId.trim() }, select: { id: true } });
        if (repUser) billRepId = repUser.id;
      }
      if (!billRepId) {
        const assignedReps = await tx.user.findMany({ where: { lorryId, role: 'REP' }, select: { id: true }, take: 2 });
        if (assignedReps.length === 1) billRepId = assignedReps[0].id;
      }

      // Find current active loading sheet for this lorry
      let activeLoading = await tx.lorryLoading.findFirst({
        where: {
          lorryId,
          status: { in: ['LOADED', 'IN_TRANSIT'] }
        },
        orderBy: { date: 'desc' },
        include: { items: true }
      });

      let subtotal = 0;
      const orderItemsToCreate = [];

      // Validate Lorry floating inventory
      if (Array.isArray(items)) {
        for (const item of items) {
          const qty = parseQty(item.quantity);
          const freeQty = parseQty(item.freeQuantity);
          if (qty <= 0 && freeQty <= 0) continue;

          const totalNeeded = roundQty(qty + freeQty);

          const lorryStock = await tx.lorryStock.findUnique({
            where: {
              lorryId_productId: {
                lorryId,
                productId: item.productId
              }
            },
            include: { product: true }
          });

          const product = lorryStock?.product || await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
          assertQtyAllowed(product, qty, freeQty);
          const availableRegular = lorryStock?.quantity || 0;
          const availableFree = lorryStock?.freeQuantity || 0;
          const totalAvailable = availableRegular + availableFree;

          if (totalAvailable + QTY_EPS < totalNeeded) {
            throw new Error(
              `Insufficient stock on Lorry ${lorry.vehicleNumber} for "${product.name}". Available in lorry: ${availableRegular} regular + ${availableFree} free (${totalAvailable} total), bill requires: ${qty} sold + ${freeQty} free (${totalNeeded} total)`
            );
          }

          const itemUnitPrice = item.unitPrice !== undefined && !isNaN(parseFloat(item.unitPrice)) && parseFloat(item.unitPrice) >= 0
            ? parseFloat(item.unitPrice)
            : product.unitPrice;

          // Line total and invoice subtotal strictly reflect billed units; promotional free units cost Rs. 0.00
          const lineTotal = roundMoney(itemUnitPrice * qty);
          subtotal += lineTotal;

          orderItemsToCreate.push({
            productId: product.id,
            quantity: qty,
            freeQuantity: freeQty,
            unitPrice: itemUnitPrice,
            lineTotal
          });

          // 1. Deduct from Lorry Floating Stock:
          // Free issue units deduct from freeQuantity bucket first; remainder deducts from regular stock
          const deductFromFree = Math.min(availableFree, freeQty);
          const freeRemainder = roundQty(freeQty - deductFromFree);
          const deductFromRegular = roundQty(qty + freeRemainder);

          await tx.lorryStock.update({
            where: {
              lorryId_productId: {
                lorryId,
                productId: item.productId
              }
            },
            data: {
              quantity: deductFromRegular > 0 ? { decrement: deductFromRegular } : undefined,
              freeQuantity: deductFromFree > 0 ? { decrement: deductFromFree } : undefined
            }
          });

          // 2. Update active loading sheet sold & free quantities if exists
          if (activeLoading) {
            const loadingItem = activeLoading.items.find(li => li.productId === item.productId);
            if (loadingItem) {
              await tx.lorryLoadingItem.update({
                where: { id: loadingItem.id },
                data: {
                  soldQty: { increment: qty },
                  freeQty: { increment: freeQty }
                }
              });
            }
          }
        }
      }

      // Process Returns & Damages
      let returnAmount = 0;
      const orderReturnsToCreate: any[] = [];
      if (Array.isArray(returnItems) && returnItems.length > 0) {
        for (const ret of returnItems) {
          const retQty = parseQty(ret.quantity);
          if (retQty <= 0) continue;

          const retProduct = await tx.product.findUniqueOrThrow({ where: { id: ret.productId } });
          assertQtyAllowed(retProduct, retQty);

          // Any warehouse item can be returned (customers may return items from older
          // paper bills issued before this system). When a matching bill exists, the
          // return value is attributed to the original billed rep.
          let sourceOrderId: string | null = null;
          let attributedLorryId: string | null = null;
          let attributedRepId: string | null = null;

          if (ret.sourceOrderId && typeof ret.sourceOrderId === 'string') {
            const explicitSource = await tx.order.findFirst({
              where: {
                id: ret.sourceOrderId,
                customerId: customer.id,
                status: { not: 'CANCELLED' }
              },
              select: { id: true, lorryId: true, repId: true }
            });
            if (explicitSource) {
              sourceOrderId = explicitSource.id;
              attributedLorryId = explicitSource.lorryId || null;
              attributedRepId = explicitSource.repId || null;
            }
          }

          if (!sourceOrderId) {
            const latestPurchase = await tx.orderItem.findFirst({
              where: {
                productId: retProduct.id,
                order: {
                  customerId: customer.id,
                  status: { not: 'CANCELLED' }
                }
              },
              include: {
                order: { select: { id: true, lorryId: true, repId: true } }
              },
              orderBy: { order: { createdAt: 'desc' } }
            });
            if (latestPurchase) {
              sourceOrderId = latestPurchase.orderId;
              attributedLorryId = latestPurchase.order.lorryId || null;
              attributedRepId = latestPurchase.order.repId || null;
            } else {
              // No earlier bill in the system (e.g. older paper bill): the collecting rep
              attributedLorryId = lorryId || null;
              attributedRepId = billRepId;
            }
          }

          const retUnitPrice = ret.unitPrice !== undefined && !isNaN(parseFloat(ret.unitPrice)) && parseFloat(ret.unitPrice) >= 0
            ? parseFloat(ret.unitPrice)
            : retProduct.unitPrice;
          const lineTotal = roundMoney(retQty * retUnitPrice);
          returnAmount += lineTotal;
          const returnType = ret.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE';

          orderReturnsToCreate.push({
            createdAt: clientMoment(req.body.billedAt),
            productId: retProduct.id,
            quantity: retQty,
            unitPrice: retUnitPrice,
            total: lineTotal,
            returnType,
            sourceOrderId,
            attributedLorryId,
            attributedRepId,
            reason: ret.reason?.trim() || (returnType === 'DAMAGE' ? 'Market return / Damaged / Expired' : 'Good condition return')
          });

          if (returnType === 'RESALE') {
            // Good condition items returned to inventory (warehouse stock)
            await tx.product.update({
              where: { id: retProduct.id },
              data: { currentStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Customer return in good condition (Bill #${paperBillNumber || 'Lorry'})`
              }
            });
          } else {
            // Damaged/Expired items tracked in damageStock - never mixed into sellable stock
            await tx.product.update({
              where: { id: retProduct.id },
              data: { damageStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'DAMAGE_RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Customer return - Damaged/Expired (Bill #${paperBillNumber || 'Lorry'}: ${ret.reason || 'Damage'})`
              }
            });
          }
        }
      }

      // Calculations: allow custom discountAmount/discountPercentage or fall back to customer profile discount
      const reqDiscountAmount = req.body.discountAmount !== undefined ? parseFloat(req.body.discountAmount) : null;
      const reqDiscountPercent = req.body.discountPercentage !== undefined ? parseFloat(req.body.discountPercentage) : null;

      let discountAmount = 0;
      if (reqDiscountAmount !== null && !isNaN(reqDiscountAmount) && reqDiscountAmount >= 0) {
        discountAmount = reqDiscountAmount;
      } else if (reqDiscountPercent !== null && !isNaN(reqDiscountPercent) && reqDiscountPercent >= 0) {
        discountAmount = (subtotal * reqDiscountPercent) / 100;
      } else {
        const discountPercentage = customer.discountPercentage || 0;
        discountAmount = (subtotal * discountPercentage) / 100;
      }

      const netTotal = Math.max(0, subtotal - discountAmount - returnAmount);

      const isCheque = paymentMethod === 'CHEQUE';
      const rawPaid = parseFloat(cashReceived !== undefined && cashReceived !== '' ? cashReceived : (paymentMethod === 'CASH' ? netTotal : 0));
      const paidAmount = isCheque
        ? netTotal
        : Math.min(netTotal, Math.max(0, isNaN(rawPaid) ? 0 : rawPaid));
      const paymentStatus = paidAmount >= netTotal ? 'PAID' : (paidAmount > 0 ? 'PARTIAL' : 'UNPAID');
      const balanceAmount = Math.max(0, netTotal - paidAmount);

      // Order number
      const todayStr = localYmd(new Date()).replace(/-/g, '');
      // Bill numbers count up; if another bill already has this number, take the next free one in the series
      const orderNumber = await freeOrderNumber(tx, trimmedClientOrderNumber || `ORD-${todayStr}-0001`);

      // 3. Create Order
      const newOrder = await tx.order.create({
        data: {
          createdAt: clientMoment(req.body.billedAt),
          orderNumber,
          clientRef: billClientRef,
          paperBillNumber: paperBillNumber?.trim() || null,
          customerId,
          lorryId,
          repId: billRepId,
          routeId: billRouteId || lorry.routeId || customer.routeId || null,
          status: 'DELIVERED',
          paymentStatus,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: isCheque ? (chequeNumber?.trim() || null) : null,
          bankName: isCheque ? (bankName?.trim() || null) : null,
          chequeDate: isCheque && chequeDate ? new Date(chequeDate) : (isCheque ? new Date() : null),
          subtotal,
          discountAmount,
          taxAmount: 0.0,
          returnAmount,
          netTotal,
          cashReceived: isCheque ? 0 : paidAmount,
          paidAmount,
          balanceAmount,
          notes: notes?.trim() || `Driver: ${lorry.driverName} (${lorry.vehicleNumber})`,
          dispatchedAt: new Date(),
          deliveredAt: new Date(),
          items: {
            create: orderItemsToCreate
          },
          returns: {
            create: orderReturnsToCreate
          }
        } as any,
        include: {
          customer: true,
          lorry: { include: { route: true } },
          route: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });

      // 3.1 If paid by Cheque, record a CustomerPayment so Cheque Management can track & clear it
      if (isCheque && netTotal > 0) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);
        const countTodayRcpt = await tx.customerPayment.count({
          where: { createdAt: { gte: startOfToday, lte: endOfToday } }
        });
        const rcptNum = `RCPT-${todayStr}-${(countTodayRcpt + 1).toString().padStart(4, '0')}`;

        const chqPayment = await tx.customerPayment.create({
          data: {
            receiptNumber: rcptNum,
            createdAt: clientMoment(req.body.billedAt),
            customerId,
            amount: netTotal,
            paymentMethod: 'CHEQUE',
            chequeNumber: chequeNumber?.trim() || `CHQ-${newOrder.orderNumber}`,
            bankName: bankName?.trim() || null,
            chequeDate: chequeDate ? new Date(chequeDate) : new Date(),
            chequeStatus: 'PENDING',
            notes: `Rep Cheque Payment for ${newOrder.orderNumber}`,
            collectedBy: lorry.driverName || 'Rep',
            lorryId
          } as any
        });

        await tx.billPaymentAllocation.create({
          data: {
            paymentId: chqPayment.id,
            orderId: newOrder.id,
            amount: netTotal,
            notes: `Cheque #${chequeNumber?.trim() || 'N/A'} for bill ${newOrder.orderNumber}`
          }
        });
      }

      // 4. Update Customer Outstanding Balance if credit/unpaid on current order, or reduce if excess return credit
      const creditAmount = balanceAmount;
      if (creditAmount > 0) {
        await tx.customer.update({
          where: { id: customerId },
          data: { outstandingBalance: { increment: creditAmount } }
        });
      } else if (returnAmount > (subtotal - discountAmount)) {
        const excessReturnCredit = returnAmount - Math.max(0, subtotal - discountAmount);
        if (excessReturnCredit > 0) {
          await tx.customer.update({
            where: { id: customerId },
            data: { outstandingBalance: { decrement: excessReturnCredit } }
          });
        }
      }

      // 5. Process Previous Bill Clearance (Bill-to-Bill Knock-off collected on this delivery visit)
      let totalPreviousBillCollected = 0;
      let totalPreviousBillCashCollected = 0;
      const settledReceipts: any[] = [];

      if (Array.isArray(settlePreviousBills) && settlePreviousBills.length > 0) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        for (const prevBill of settlePreviousBills) {
          const prevPayAmount = parseFloat(prevBill.amount);
          if (isNaN(prevPayAmount) || prevPayAmount <= 0) continue;

          const targetOrder = await tx.order.findUnique({
            where: { id: prevBill.orderId }
          });
          if (!targetOrder) continue;

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0
            ? targetOrder.balanceAmount
            : Math.max(0, targetOrder.netTotal - currentPaid);
          const applyAmt = Math.min(prevPayAmount, currentBal);
          if (applyAmt <= 0) continue;

          const countTodayRcpt = await tx.customerPayment.count({
            where: { createdAt: { gte: startOfToday, lte: endOfToday } }
          });
          const rcptNum: string = `RCPT-${todayStr}-${(countTodayRcpt + settledReceipts.length + 1).toString().padStart(4, '0')}`;

          const prevMethod = prevBill.paymentMethod || 'CASH';

          // Create payment receipt for previous bill clearance
          const paymentReceipt: any = await tx.customerPayment.create({
            data: {
              receiptNumber: rcptNum,
              createdAt: clientMoment(req.body.billedAt),
              customerId,
              amount: applyAmt,
              paymentMethod: prevMethod,
              notes: `Cleared Previous Bill ${targetOrder.orderNumber} during Delivery ${orderNumber}`,
              collectedBy: lorry.driverName || 'Driver',
              lorryId
            }
          });

          // Create allocation link
          await tx.billPaymentAllocation.create({
            data: {
              paymentId: paymentReceipt.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Delivery knock-off on ${orderNumber}`
            }
          });

          // Update previous order paid amount and balance
          const updatedPaid = currentPaid + applyAmt;
          const updatedBal = Math.max(0, targetOrder.netTotal - updatedPaid);
          const updatedStatus = updatedBal <= 0 ? 'PAID' : 'PARTIAL';

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: updatedPaid,
              balanceAmount: updatedBal,
              cashReceived: prevMethod === 'CASH' ? updatedPaid : targetOrder.cashReceived,
              paymentStatus: updatedStatus
            }
          });

          // Decrement customer outstanding balance for cleared previous bill
          await tx.customer.update({
            where: { id: customerId },
            data: { outstandingBalance: { decrement: applyAmt } }
          });

          if (prevMethod === 'CASH') {
            totalPreviousBillCashCollected += applyAmt;
          }
          totalPreviousBillCollected += applyAmt;
          settledReceipts.push(paymentReceipt);
        }
      }

      // 6. Update Loading sheet cumulative stats (Current bill cash + previous bill collected cash)
      // Note: Only physical cash increments cashCollected so day-end physical cash handover reconciles accurately
      const currentBillCash = isCheque ? 0 : paidAmount;
      const totalCashFromVisit = currentBillCash + totalPreviousBillCashCollected;
      if (activeLoading) {
        await tx.lorryLoading.update({
          where: { id: activeLoading.id },
          data: {
            totalSoldItems: { increment: orderItemsToCreate.reduce((a, b) => a + b.quantity, 0) },
            totalFreeItems: { increment: orderItemsToCreate.reduce((a, b) => a + (b.freeQuantity || 0), 0) },
            totalSalesAmount: { increment: netTotal },
            cashCollected: { increment: totalCashFromVisit },
            creditGiven: { increment: creditAmount > 0 ? creditAmount : 0 }
          }
        });
      }

      await roundQtyNoise(tx);
      if (activeLoading) await syncLoadingTotals(tx, activeLoading.id);
      const momentLoadingId = await loadingForMoment(tx, lorryId, newOrder.createdAt);
      if (momentLoadingId && momentLoadingId !== activeLoading?.id) await syncLoadingTotals(tx, momentLoadingId);
      return {
        ...newOrder,
        previousBillsSettled: settledReceipts,
        totalPreviousBillCollected
      };
    });

    res.status(201).json(orderResult);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 5. DAY-END LORRY SETTLEMENT & UNSOLD RETURN TO WAREHOUSE
// ========================================================
// Reconcile loaded vs sold vs returned.
// Any returned unsold stock is credited back to Main Warehouse stock.
// Next free gate pass number for today (e.g. LOAD-20261030-003)
async function nextGatePassNumber(db: any) {
  const prefix = `LOAD-${localYmd(new Date()).replace(/-/g, '')}-`;
  const todays: Array<{ loadingNumber: string }> = await db.lorryLoading.findMany({ where: { loadingNumber: { startsWith: prefix } }, select: { loadingNumber: true } });
  const maxSeq = todays.reduce((m, l) => {
    const n = parseInt(l.loadingNumber.slice(prefix.length), 10);
    return Number.isFinite(n) ? Math.max(m, n) : m;
  }, 0);
  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
}

// Units a gate pass line had to account for: loaded + received (transfers, carried in) - sent away
const lineNetLoaded = (i: any) =>
  (i.loadedQty || 0) + (i.loadedFreeQty || 0) + (i.transferredInQty || 0) + (i.transferredInFreeQty || 0) +
  (i.carriedInQty || 0) + (i.carriedInFreeQty || 0) - (i.transferredOutQty || 0) - (i.transferredOutFreeQty || 0);

// Cash-only settlement: the trip's cash is handed over and its gate pass closes, but the stock stays on the
// lorry. What is on the lorry is written on the closed pass as "carried out" and opens the next gate pass as
// "carried in" (no warehouse movement), so the next full settlement counts it.
async function settleCashOnly(tx: any, lorry: { id: string; vehicleNumber: string; routeId: string | null }, loadingId: string, cashHandover: any, notes: any) {
  await syncLoadingTotals(tx, loadingId);
  const loading = await tx.lorryLoading.findUniqueOrThrow({ where: { id: loadingId }, include: { items: true } });
  if (loading.lorryId !== lorry.id) throw new Error('This gate pass belongs to another lorry.');
  if (loading.status === 'SETTLED') throw new Error(`Gate pass ${loading.loadingNumber} is already settled.`);

  const stock: Array<{ productId: string; quantity: number; freeQuantity: number }> = await tx.lorryStock.findMany({
    where: { lorryId: lorry.id, OR: [{ quantity: { gt: QTY_EPS } }, { freeQuantity: { gt: QTY_EPS } }] }
  });
  const onLorry = new Map(stock.map(st => [st.productId, { reg: roundQty(Math.max(0, st.quantity || 0)), free: roundQty(Math.max(0, st.freeQuantity || 0)) }]));

  for (const it of loading.items) {
    const c = onLorry.get(it.productId) || { reg: 0, free: 0 };
    const discrepancy = roundQty(lineNetLoaded(it) - ((it.soldQty || 0) + (it.freeQty || 0) + c.reg + c.free));
    await tx.lorryLoadingItem.update({
      where: { id: it.id },
      data: { carriedOutQty: c.reg, carriedOutFreeQty: c.free, returnedQty: 0, returnedFreeQty: 0, discrepancyQty: discrepancy }
    });
  }

  let carried = 0;
  for (const c of onLorry.values()) carried += c.reg + c.free;
  carried = roundQty(carried);

  let next: { id: string; loadingNumber: string } | null = null;
  if (carried > 0) {
    const number = await nextGatePassNumber(tx);
    next = await tx.lorryLoading.create({
      data: {
        loadingNumber: number,
        lorryId: lorry.id,
        routeId: lorry.routeId,
        status: 'LOADED',
        date: new Date(),
        totalLoadedItems: 0,
        notes: `Carried over from ${loading.loadingNumber}: ${carried} units still on the lorry (cash-only settlement)`
      },
      select: { id: true, loadingNumber: true }
    });
    for (const [productId, c] of onLorry) {
      await tx.lorryLoadingItem.create({
        data: { loadingId: next!.id, productId, loadedQty: 0, loadedFreeQty: 0, carriedInQty: c.reg, carriedInFreeQty: c.free,
          soldQty: 0, freeQty: 0, returnedQty: 0, returnedFreeQty: 0, discrepancyQty: 0 }
      });
    }
  }

  await roundQtyNoise(tx);
  const note = `[Cash-only settlement: ${carried} units stayed on the lorry${next ? `, carried to ${next.loadingNumber}` : ''}]`;
  const settled = await tx.lorryLoading.update({
    where: { id: loadingId },
    data: {
      status: 'SETTLED',
      settledAt: new Date(),
      totalReturnedItems: 0,
      cashCollected: cashHandover !== undefined ? parseFloat(cashHandover) || 0 : loading.cashCollected,
      notes: [notes?.trim() || loading.notes, note].filter(Boolean).join('\n')
    },
    include: { lorry: { include: { route: true } }, items: { include: { product: true } } }
  });
  return { ...settled, cashOnly: true, carriedUnits: carried, nextLoadingNumber: next?.loadingNumber || null };
}

app.post('/api/lorries/:id/settle', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { loadingId, returns, cashHandover, notes, cashOnly } = req.body;
  // returns: [{ productId: string, returnedQty: number }]

  try {
    const settlementSummary = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      if (cashOnly) return settleCashOnly(tx, lorry, loadingId, cashHandover, notes);

      // Bring sold units / cash / sales up to date from the real bills before reconciling
      await syncLoadingTotals(tx, loadingId);
      const loading = await tx.lorryLoading.findUniqueOrThrow({
        where: { id: loadingId },
        include: { items: { include: { product: true } } }
      });

      let totalReturned = 0;
      let totalReturnedFree = 0;

      // Process each returned product
      for (const ret of returns || []) {
        const returnQty = parseQty(ret.returnedQty);
        const returnFreeQty = parseQty(ret.returnedFreeQty);
        if (returnQty < 0 && returnFreeQty < 0) continue;

        totalReturned += Math.max(0, returnQty);
        totalReturnedFree += Math.max(0, returnFreeQty);

        // 1. Credit back to Main Warehouse (Regular and Free Issue separately)
        if (returnQty > 0 || returnFreeQty > 0) {
          await tx.product.update({
            where: { id: ret.productId },
            data: {
              currentStock: returnQty > 0 ? { increment: returnQty } : undefined,
              freeStock: returnFreeQty > 0 ? { increment: returnFreeQty } : undefined
            }
          });

          if (returnQty > 0) {
            await tx.stockMovement.create({
              data: {
                productId: ret.productId,
                type: 'LORRY_RETURN',
                quantity: returnQty,
                isFreeIssue: false,
                referenceId: loading.loadingNumber,
                notes: `Unsold regular stock returned from Lorry ${lorry.vehicleNumber}`
              }
            });
          }

          if (returnFreeQty > 0) {
            await tx.stockMovement.create({
              data: {
                productId: ret.productId,
                type: 'LORRY_RETURN',
                quantity: returnFreeQty,
                isFreeIssue: true,
                referenceId: loading.loadingNumber,
                notes: `Unsold free issue stock returned from Lorry ${lorry.vehicleNumber} (Cost: Rs. 0.00)`
              }
            });
          }
        }

        // 2. Update loading item line (returned + calculate discrepancy)
        const itemLine = loading.items.find(i => i.productId === ret.productId);
        if (itemLine) {
          const totalDispatched = itemLine.soldQty + (itemLine.freeQty || 0);
          const totalNetLoaded = lineNetLoaded(itemLine);
          const discrepancy = roundQty(totalNetLoaded - (totalDispatched + returnQty + returnFreeQty));
          await tx.lorryLoadingItem.update({
            where: { id: itemLine.id },
            data: {
              returnedQty: returnQty,
              returnedFreeQty: returnFreeQty,
              discrepancyQty: discrepancy
            }
          });
        }

        // 3. Clear Lorry Floating Stock for settled products
        await tx.lorryStock.upsert({
          where: {
            lorryId_productId: {
              lorryId,
              productId: ret.productId
            }
          },
          update: { quantity: 0, freeQuantity: 0 },
          create: {
            lorryId,
            productId: ret.productId,
            quantity: 0,
            freeQuantity: 0
          }
        });
      }

      // Anything else still on the lorry (e.g. stock that came in by a transfer before the gate pass was opened)
      // goes back to the warehouse too, so a settled lorry holds nothing.
      const settledIds = new Set((returns || []).map((r: any) => r.productId));
      const leftovers = await tx.lorryStock.findMany({
        where: { lorryId, productId: { notIn: Array.from(settledIds) as string[] }, OR: [{ quantity: { not: 0 } }, { freeQuantity: { not: 0 } }] },
        include: { product: { select: { name: true } } }
      });
      for (const ls of leftovers) {
        const reg = roundQty(Math.max(0, ls.quantity || 0));
        const free = roundQty(Math.max(0, ls.freeQuantity || 0));
        if (reg > 0 || free > 0) {
          await tx.product.update({
            where: { id: ls.productId },
            data: { currentStock: reg > 0 ? { increment: reg } : undefined, freeStock: free > 0 ? { increment: free } : undefined }
          });
          for (const [q, isFree] of [[reg, false], [free, true]] as Array<[number, boolean]>) {
            if (q <= 0) continue;
            await tx.stockMovement.create({
              data: { productId: ls.productId, type: 'LORRY_RETURN', quantity: q, isFreeIssue: isFree, referenceId: loading.loadingNumber,
                notes: `${isFree ? 'Free issue stock' : 'Stock'} left on Lorry ${lorry.vehicleNumber} (not on gate pass) returned at settlement` }
            });
          }
          totalReturned += reg;
          totalReturnedFree += free;
        }
        await tx.lorryStock.update({ where: { id: ls.id }, data: { quantity: 0, freeQuantity: 0 } });
      }

      await roundQtyNoise(tx);

      // Mark Loading Sheet as SETTLED
      const settledLoading = await tx.lorryLoading.update({
        where: { id: loadingId },
        data: {
          status: 'SETTLED',
          settledAt: new Date(),
          totalReturnedItems: totalReturned + totalReturnedFree,
          cashCollected: cashHandover !== undefined ? parseFloat(cashHandover) : loading.cashCollected,
          notes: notes?.trim() || loading.notes
        },
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        }
      });

      return settledLoading;
    });

    res.json(settlementSummary);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 6. CUSTOMER & CLIENT DIRECTORY
// ========================================================

// List customers
app.get('/api/customers', async (req: Request, res: Response) => {
  try {
    const { search, routeId } = req.query;
    const where: any = {};

    if (search && typeof search === 'string') {
      where.OR = [
        { name: textMatch(search) },
        { code: textMatch(search) },
        { phone: textMatch(search) },
        { companyName: textMatch(search) }
      ];
    }

    if (routeId === 'UNASSIGNED') {
      where.routeId = null;
    } else if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }

    const customers = await prisma.customer.findMany({
      where,
      include: {
        route: true,
        _count: { select: { orders: true, payments: true } }
      },
      orderBy: { name: 'asc' }
    });
    res.json(customers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create customer
app.post('/api/customers', async (req: Request, res: Response) => {
  try {
    const { name, companyName, phone, deliveryAddress, city, routeId, pricingTier, discountPercentage, creditLimit } = req.body;

    if (!name || !phone || !deliveryAddress) {
      return res.status(400).json({ error: 'Name, Phone, and Delivery Address are required.' });
    }

    const trimmedRouteId = typeof routeId === 'string' ? routeId.trim() : '';
    if (!trimmedRouteId) {
      return res.status(400).json({ error: 'Assigned Route is required. Every customer must belong to an active route.' });
    }

    const routeExists = await prisma.route.findUnique({ where: { id: trimmedRouteId } });
    if (!routeExists) {
      return res.status(400).json({ error: 'The selected route does not exist. Please select a valid route.' });
    }

    const trimmedName = name.trim();
    const trimmedPhone = phone.trim();

    // Prevent duplicate clients (e.g. double-tap on mobile APK or re-registering same shop)
    const samePhoneCandidates = await prisma.customer.findMany({
      where: { phone: trimmedPhone },
      include: { route: true }
    });
    const duplicate = samePhoneCandidates.find(
      c => c.name.trim().toLowerCase() === trimmedName.toLowerCase()
    );
    if (duplicate) {
      const ageMs = Date.now() - new Date(duplicate.createdAt).getTime();
      if (ageMs < 15000) {
        // Idempotent return if accidental double-tap within 15s
        return res.status(200).json(duplicate);
      }
      return res.status(400).json({
        error: `Client "${duplicate.name}" (${duplicate.code}) with phone ${duplicate.phone} already exists.`
      });
    }

    // Generate next unique CUST-XXX code safely (handles deleted clients without code collisions)
    const existingCodes = await prisma.customer.findMany({
      where: { code: { startsWith: 'CUST-' } },
      select: { code: true }
    });
    let maxNum = 0;
    for (const row of existingCodes) {
      const num = parseInt(row.code.replace('CUST-', ''), 10);
      if (!isNaN(num) && num > maxNum) maxNum = num;
    }
    const code = `CUST-${(maxNum + 1).toString().padStart(3, '0')}`;

    const customer = await prisma.customer.create({
      data: {
        code,
        name: trimmedName,
        companyName: companyName?.trim() || null,
        phone: trimmedPhone,
        deliveryAddress: deliveryAddress.trim(),
        city: city?.trim() || 'Local',
        routeId: trimmedRouteId,
        pricingTier: pricingTier || 'STANDARD',
        discountPercentage: parseFloat(discountPercentage || 0),
        creditLimit: parseFloat(creditLimit || 50000)
      },
      include: { route: true }
    });

    res.status(201).json(customer);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update customer
app.put('/api/customers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, companyName, phone, deliveryAddress, city, routeId, pricingTier, discountPercentage, creditLimit, outstandingBalance } = req.body;

    let targetRouteId: string | undefined = undefined;
    if (routeId !== undefined) {
      const trimmedRouteId = typeof routeId === 'string' ? routeId.trim() : '';
      if (!trimmedRouteId) {
        return res.status(400).json({ error: 'Assigned Route is required. Every customer must belong to an active route.' });
      }
      const routeExists = await prisma.route.findUnique({ where: { id: trimmedRouteId } });
      if (!routeExists) {
        return res.status(400).json({ error: 'The selected route does not exist. Please select a valid route.' });
      }
      targetRouteId = trimmedRouteId;
    }

    const updated = await prisma.customer.update({
      where: { id },
      data: {
        name: name?.trim(),
        companyName: companyName?.trim(),
        phone: phone?.trim(),
        deliveryAddress: deliveryAddress?.trim(),
        city: city?.trim(),
        routeId: targetRouteId,
        pricingTier,
        discountPercentage: discountPercentage !== undefined ? parseFloat(discountPercentage) : undefined,
        creditLimit: creditLimit !== undefined ? parseFloat(creditLimit) : undefined,
        outstandingBalance: outstandingBalance !== undefined ? parseFloat(outstandingBalance) : undefined
      },
      include: { route: true }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete customer (with clean transactional cleanup of dependent orders/payments)
app.delete('/api/customers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.customer.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    if (existing.code === 'WALK-IN') {
      return res.status(400).json({ error: 'Cannot delete the Walk-in Counter customer.' });
    }

    await prisma.$transaction(async (tx) => {
      const custOrders = await tx.order.findMany({ where: { customerId: id }, select: { id: true } });
      const orderIds = custOrders.map(o => o.id);
      const custPayments = await tx.customerPayment.findMany({ where: { customerId: id }, select: { id: true } });
      const paymentIds = custPayments.map(p => p.id);

      if (orderIds.length > 0 || paymentIds.length > 0) {
        await tx.billPaymentAllocation.deleteMany({
          where: {
            OR: [
              ...(orderIds.length > 0 ? [{ orderId: { in: orderIds } }] : []),
              ...(paymentIds.length > 0 ? [{ paymentId: { in: paymentIds } }] : [])
            ]
          }
        });
      }

      await tx.customerPayment.deleteMany({ where: { customerId: id } });
      await tx.order.deleteMany({ where: { customerId: id } });
      await tx.customer.delete({ where: { id } });
    });

    res.json({ success: true, message: `Client "${existing.name}" deleted successfully.` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Customer order history
app.get('/api/customers/:id/orders', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orders = await prisma.order.findMany({
      where: { customerId: id },
      include: {
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get all products that this customer has ever been billed for
app.get('/api/customers/:id/billed-products', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orderItems = await prisma.orderItem.findMany({
      where: {
        order: {
          customerId: id,
          status: { not: 'CANCELLED' }
        }
      },
      include: {
        product: true,
        order: {
          include: {
            lorry: true
          }
        }
      },
      orderBy: { order: { createdAt: 'desc' } }
    });

    const repIds = Array.from(new Set(orderItems.map(i => i.order.repId).filter((x): x is string => !!x)));
    const repNames = new Map(
      (repIds.length ? await prisma.user.findMany({ where: { id: { in: repIds } }, select: { id: true, fullName: true } }) : [])
        .map(u => [u.id, u.fullName])
    );

    const productMap = new Map<string, any>();
    for (const item of orderItems) {
      if (!item.product) continue;
      const sourceEntry = {
        repId: item.order.repId || null,
        repName: (item.order.repId && repNames.get(item.order.repId)) || null,
        orderId: item.orderId,
        orderNumber: item.order.orderNumber,
        paperBillNumber: item.order.paperBillNumber,
        lorryId: item.order.lorryId,
        vehicleNumber: item.order.lorry?.vehicleNumber || null,
        driverName: item.order.lorry?.driverName || null,
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        createdAt: item.order.createdAt
      };

      if (!productMap.has(item.productId)) {
        productMap.set(item.productId, {
          ...item.product,
          lastBilledPrice: item.unitPrice,
          lastBilledAt: item.order.createdAt,
          lastOrderNumber: item.order.paperBillNumber || item.order.orderNumber,
          totalPurchasedQty: item.quantity,
          sourceOrders: [sourceEntry]
        });
      } else {
        const existing = productMap.get(item.productId);
        existing.totalPurchasedQty += item.quantity;
        if (!existing.sourceOrders.some((so: any) => so.orderId === item.orderId)) {
          existing.sourceOrders.push(sourceEntry);
        }
      }
    }

    res.json(Array.from(productMap.values()));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get unpaid / partially paid bills for a customer (for Bill-to-Bill knock-off)
app.get('/api/customers/:id/unpaid-bills', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const unpaidOrders = await prisma.order.findMany({
      where: {
        customerId: id,
        paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
        status: { not: 'CANCELLED' }
      },
      include: {
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } },
        allocations: {
          include: { payment: true },
          orderBy: { createdAt: 'desc' }
        }
      },
      orderBy: { createdAt: 'asc' } // Oldest first (FIFO)
    });

    const now = new Date().getTime();
    const formatted = unpaidOrders.map(order => {
      // Dynamic balance calculation if balanceAmount wasn't explicitly populated
      const computedBalance = order.balanceAmount > 0
        ? order.balanceAmount
        : Math.max(0, order.netTotal - (order.paidAmount || 0));
      const daysOpen = Math.floor((now - new Date(order.createdAt).getTime()) / (1000 * 60 * 60 * 24));

      return {
        ...order,
        balanceAmount: computedBalance,
        daysOpen
      };
    });

    res.json(formatted);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Record customer payment (settles credit balance owed with bill-to-bill knock-off)
app.post('/api/customers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      amount,
      paymentMethod,
      chequeNumber,
      bankName,
      chequeDate,
      reference,
      notes,
      collectedBy,
      lorryId,
      allocations // optional array of { orderId: string, amount: number }
    } = req.body;

    const payAmount = parseFloat(amount);
    if (isNaN(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: 'Valid positive payment amount required.' });
    }

    const customer = await prisma.customer.findUniqueOrThrow({
      where: { id },
      include: { route: true }
    });

    // Generate unique receipt number: RCPT-YYYYMMDD-XXXX
    const today = new Date();
    const dateStr = localYmd(today).replace(/-/g, '');
    const startOfToday = new Date(today);
    startOfToday.setHours(0, 0, 0, 0);
    const endOfToday = new Date(today);
    endOfToday.setHours(23, 59, 59, 999);

    const countToday = await prisma.customerPayment.count({
      where: {
        createdAt: {
          gte: startOfToday,
          lte: endOfToday
        }
      }
    });
    const receiptNumber = `RCPT-${dateStr}-${(countToday + 1).toString().padStart(4, '0')}`;

    // Execute in transaction: create payment receipt, create allocations, update bill balances, decrement customer balance
    const result = await prisma.$transaction(async (tx) => {
      const payment = await tx.customerPayment.create({
        data: {
          createdAt: clientMoment(req.body.paidAt),
          receiptNumber,
          customerId: id,
          amount: payAmount,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: chequeNumber?.trim() || null,
          bankName: bankName?.trim() || null,
          chequeDate: chequeDate ? new Date(chequeDate) : null,
          chequeStatus: paymentMethod === 'CHEQUE' ? 'PENDING' : null,
          reference: reference?.trim() || null,
          notes: notes?.trim() || null,
          collectedBy: collectedBy?.trim() || null,
          lorryId: lorryId || null
        } as any,
        include: {
          customer: true,
          lorry: true
        }
      });

      // If collected on a lorry in cash, update the active lorry loading sheet's cashCollected
      if (lorryId && (paymentMethod === 'CASH' || !paymentMethod)) {
        const activeLoading = await tx.lorryLoading.findFirst({
          where: {
            lorryId,
            status: { in: ['LOADED', 'IN_TRANSIT'] }
          },
          orderBy: { date: 'desc' }
        });
        if (activeLoading) {
          await tx.lorryLoading.update({
            where: { id: activeLoading.id },
            data: {
              cashCollected: { increment: payAmount }
            }
          });
        }
      }

      // Bill-to-Bill Knock-off Allocation
      let remainingToAllocate = payAmount;
      const allocationRecords = [];

      if (Array.isArray(allocations) && allocations.length > 0) {
        // Specific user-defined allocations
        for (const alloc of allocations) {
          const allocAmt = parseFloat(alloc.amount);
          if (allocAmt <= 0) continue;

          const targetOrder = await tx.order.findUnique({ where: { id: alloc.orderId } });
          if (!targetOrder) continue;

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0 ? targetOrder.balanceAmount : Math.max(0, targetOrder.netTotal - currentPaid);
          const applyAmt = Math.min(allocAmt, currentBal);
          const newPaid = currentPaid + applyAmt;
          const newBal = Math.max(0, targetOrder.netTotal - newPaid);
          const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

          const createdAlloc = await tx.billPaymentAllocation.create({
            data: {
              paymentId: payment.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Allocated to Bill ${targetOrder.orderNumber}`
            }
          });
          allocationRecords.push(createdAlloc);

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              cashReceived: newPaid,
              paymentStatus: newStatus
            }
          });
        }
      } else {
        // Automatic FIFO (First-In, First-Out) knock-off against oldest unpaid bills
        const unpaidBills = await tx.order.findMany({
          where: {
            customerId: id,
            paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
            status: { not: 'CANCELLED' }
          },
          orderBy: { createdAt: 'asc' }
        });

        for (const bill of unpaidBills) {
          if (remainingToAllocate <= 0) break;

          const currentPaid = bill.paidAmount || 0;
          const currentBal = bill.balanceAmount > 0 ? bill.balanceAmount : Math.max(0, bill.netTotal - currentPaid);
          if (currentBal <= 0) continue;

          const applyAmt = Math.min(remainingToAllocate, currentBal);
          remainingToAllocate -= applyAmt;

          const newPaid = currentPaid + applyAmt;
          const newBal = Math.max(0, bill.netTotal - newPaid);
          const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

          const createdAlloc = await tx.billPaymentAllocation.create({
            data: {
              paymentId: payment.id,
              orderId: bill.id,
              amount: applyAmt,
              notes: `Auto FIFO knock-off for Bill ${bill.orderNumber}`
            }
          });
          allocationRecords.push(createdAlloc);

          await tx.order.update({
            where: { id: bill.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              cashReceived: newPaid,
              paymentStatus: newStatus
            }
          });
        }
      }

      const updatedCustomer = await tx.customer.update({
        where: { id },
        data: {
          outstandingBalance: { decrement: payAmount }
        },
        include: { route: true }
      });

      if (lorryId) {
        const momentId = await loadingForMoment(tx, lorryId, payment.createdAt);
        await syncLoadingTotals(tx, momentId);
        const open = await tx.lorryLoading.findFirst({
          where: { lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } }, orderBy: { date: 'desc' }, select: { id: true }
        });
        if (open && open.id !== momentId) await syncLoadingTotals(tx, open.id);
      }
      return { payment, allocations: allocationRecords, customer: updatedCustomer };
    });

    res.status(201).json({
      message: `Payment of ${payAmount} recorded for ${customer.name}. Receipt: ${receiptNumber}.`,
      payment: { ...result.payment, customer: result.customer },
      allocations: result.allocations,
      customer: result.customer
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// List customer payment receipts
app.get('/api/customers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payments = await prisma.customerPayment.findMany({
      where: { customerId: id },
      include: {
        lorry: true,
        allocations: {
          include: {
            order: {
              select: {
                id: true,
                orderNumber: true,
                netTotal: true,
                paperBillNumber: true,
                paymentMethod: true,
                createdAt: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(payments.map(p => ({ ...p, billCheque: isBillTimeCheque(p) })));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// List all customer payments (with optional filters by lorryId, customerId, date range)
app.get('/api/customer-payments', async (req: Request, res: Response) => {
  try {
    const { lorryId, customerId, from, to } = req.query;
    const where: any = {};
    if (lorryId) where.lorryId = String(lorryId);
    if (customerId) where.customerId = String(customerId);
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(String(from));
      if (to) {
        const toDate = new Date(String(to));
        toDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = toDate;
      }
    }
    const payments = await prisma.customerPayment.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        allocations: {
          include: {
            order: {
              select: {
                id: true,
                orderNumber: true,
                netTotal: true,
                paperBillNumber: true,
                paymentMethod: true,
                createdAt: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(payments.map(p => ({ ...p, billCheque: isBillTimeCheque(p) })));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Void / Delete customer payment (restores credit balance and reverses allocations)
app.delete('/api/customer-payments/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payment = await prisma.customerPayment.findUniqueOrThrow({
      where: { id },
      include: { allocations: true }
    });

    // A bounced cheque was already taken off its bills and added back to the customer's balance
    // when it bounced; reversing it again here counted the debt twice.
    const alreadyReversed = (payment as any).chequeStatus === 'BOUNCED';

    await prisma.$transaction(async (tx) => {
      // Revert allocations from orders
      for (const alloc of alreadyReversed ? [] : payment.allocations) {
        const order = await tx.order.findUnique({ where: { id: alloc.orderId } });
        if (order) {
          const newPaid = Math.max(0, (order.paidAmount || 0) - alloc.amount);
          const newBal = Math.max(0, order.netTotal - newPaid);
          const newStatus = newPaid <= 0 ? 'UNPAID' : (newBal <= 0 ? 'PAID' : 'PARTIAL');

          await tx.order.update({
            where: { id: order.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              cashReceived: newPaid,
              paymentStatus: newStatus
            }
          });
        }
        await tx.billPaymentAllocation.delete({ where: { id: alloc.id } });
      }

      if (!alreadyReversed) {
        await tx.customer.update({
          where: { id: payment.customerId },
          data: {
            outstandingBalance: { increment: payment.amount }
          }
        });
      }
      await tx.billPaymentAllocation.deleteMany({ where: { paymentId: id } });

      await tx.customerPayment.delete({
        where: { id }
      });
      // A voided lorry collection no longer counts as cash on that trip's loading sheet
      if ((payment as any).lorryId) {
        await syncLoadingTotals(tx, await loadingForMoment(tx, (payment as any).lorryId, payment.createdAt));
      }
    });

    res.json({
      message: `Payment receipt ${payment.receiptNumber} voided. Customer balance restored by ${payment.amount}.`
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 6.1 CHEQUE MANAGEMENT (REP & OFFICE CHEQUES)
// ========================================================

// Get all cheques with search and status filtering
app.get('/api/cheques', async (req: Request, res: Response) => {
  try {
    const { status, search } = req.query;
    const where: any = {
      paymentMethod: 'CHEQUE'
    };

    if (status && status !== 'ALL') {
      where.chequeStatus = status;
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.trim();
      where.OR = [
        { chequeNumber: textMatch(q) },
        { bankName: textMatch(q) },
        { receiptNumber: textMatch(q) },
        { notes: textMatch(q) },
        { customer: { name: textMatch(q) } },
        { customer: { code: textMatch(q) } }
      ];
    }

    const cheques = await prisma.customerPayment.findMany({
      where,
      orderBy: [
        { chequeDate: 'asc' },
        { createdAt: 'desc' }
      ],
      include: {
        customer: {
          include: { route: true }
        },
        lorry: true,
        allocations: {
          include: {
            order: true
          }
        }
      }
    });

    res.json(cheques);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get Cheque Management statistics & summary KPIs
app.get('/api/cheques/stats', async (_req: Request, res: Response) => {
  try {
    const allCheques = await prisma.customerPayment.findMany({
      where: { paymentMethod: 'CHEQUE' }
    });

    const now = new Date();
    now.setHours(23, 59, 59, 999);

    let pendingCount = 0;
    let pendingAmount = 0;
    let maturedCount = 0;
    let maturedAmount = 0;
    let depositedCount = 0;
    let depositedAmount = 0;
    let clearedCount = 0;
    let clearedAmount = 0;
    let bouncedCount = 0;
    let bouncedAmount = 0;
    let totalCount = allCheques.length;
    let totalAmount = 0;

    for (const chq of allCheques) {
      const amt = chq.amount || 0;
      totalAmount += amt;
      const status = (chq as any).chequeStatus || 'PENDING';

      if (status === 'PENDING') {
        pendingCount++;
        pendingAmount += amt;
        if (chq.chequeDate && new Date(chq.chequeDate) <= now) {
          maturedCount++;
          maturedAmount += amt;
        }
      } else if (status === 'DEPOSITED') {
        depositedCount++;
        depositedAmount += amt;
      } else if (status === 'CLEARED') {
        clearedCount++;
        clearedAmount += amt;
      } else if (status === 'BOUNCED') {
        bouncedCount++;
        bouncedAmount += amt;
      }
    }

    res.json({
      totalCount,
      totalAmount,
      pendingCount,
      pendingAmount,
      maturedCount,
      maturedAmount,
      depositedCount,
      depositedAmount,
      clearedCount,
      clearedAmount,
      bouncedCount,
      bouncedAmount
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Update Cheque status (PENDING, DEPOSITED, CLEARED, BOUNCED)
app.put('/api/cheques/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, depositBank, depositDate, clearedDate, bounceReason, notes } = req.body;

    if (!['PENDING', 'DEPOSITED', 'CLEARED', 'BOUNCED'].includes(status)) {
      return res.status(400).json({ error: 'Invalid cheque status.' });
    }

    const payment = await prisma.customerPayment.findUniqueOrThrow({
      where: { id },
      include: {
        allocations: {
          include: { order: true }
        },
        customer: true
      }
    });

    const previousStatus = (payment as any).chequeStatus || 'PENDING';

    await prisma.$transaction(async (tx) => {
      const updateData: any = {
        chequeStatus: status
      };

      if (notes !== undefined) updateData.notes = notes;

      if (status === 'DEPOSITED') {
        updateData.depositDate = depositDate ? new Date(depositDate) : new Date();
        if (depositBank) updateData.depositBank = depositBank.trim();
      } else if (status === 'CLEARED') {
        updateData.clearedDate = clearedDate ? new Date(clearedDate) : new Date();
      } else if (status === 'BOUNCED') {
        updateData.bouncedDate = new Date();
        updateData.bounceReason = bounceReason?.trim() || 'Payment bounced / returned by bank';
      }

      // If transition to BOUNCED: reverse order payments and restore customer outstanding credit
      if (status === 'BOUNCED' && previousStatus !== 'BOUNCED') {
        for (const alloc of payment.allocations) {
          const order = alloc.order;
          if (order) {
            const newPaid = Math.max(0, (order.paidAmount || 0) - alloc.amount);
            const newBal = Math.max(0, order.netTotal - newPaid);
            const newStatus = newPaid <= 0 ? 'UNPAID' : (newBal <= 0 ? 'PAID' : 'PARTIAL');

            await tx.order.update({
              where: { id: order.id },
              data: {
                paidAmount: newPaid,
                balanceAmount: newBal,
                paymentStatus: newStatus
              }
            });
          }
        }

        // Re-open debt on customer balance
        await tx.customer.update({
          where: { id: payment.customerId },
          data: {
            outstandingBalance: { increment: payment.amount }
          }
        });
      }

      // If recovering from a BOUNCED state back to PENDING/DEPOSITED/CLEARED
      if (previousStatus === 'BOUNCED' && status !== 'BOUNCED') {
        for (const alloc of payment.allocations) {
          const order = alloc.order;
          if (order) {
            const newPaid = Math.min(order.netTotal, (order.paidAmount || 0) + alloc.amount);
            const newBal = Math.max(0, order.netTotal - newPaid);
            const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

            await tx.order.update({
              where: { id: order.id },
              data: {
                paidAmount: newPaid,
                balanceAmount: newBal,
                paymentStatus: newStatus
              }
            });
          }
        }

        // Decrement customer outstanding balance as cheque is no longer bounced
        await tx.customer.update({
          where: { id: payment.customerId },
          data: {
            outstandingBalance: { decrement: payment.amount }
          }
        });
      }

      await tx.customerPayment.update({
        where: { id },
        data: updateData
      });
    });

    const updated = await prisma.customerPayment.findUnique({
      where: { id },
      include: {
        customer: true,
        lorry: true,
        allocations: {
          include: { order: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update Cheque details (edit Cheque #, bank, maturity date, notes)
app.put('/api/cheques/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { chequeNumber, bankName, chequeDate, notes, depositBank } = req.body;

    const data: any = {};
    if (chequeNumber !== undefined) data.chequeNumber = chequeNumber.trim();
    if (bankName !== undefined) data.bankName = bankName ? bankName.trim() : null;
    if (chequeDate !== undefined) data.chequeDate = chequeDate ? new Date(chequeDate) : null;
    if (notes !== undefined) data.notes = notes ? notes.trim() : null;
    if (depositBank !== undefined) data.depositBank = depositBank ? depositBank.trim() : null;

    const updated = await prisma.customerPayment.update({
      where: { id },
      data,
      include: {
        customer: true,
        lorry: true,
        allocations: {
          include: { order: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 7. ORDERS & BILL HISTORY
// ========================================================

// List orders with filter
app.get('/api/orders', async (req: Request, res: Response) => {
  try {
    const { status, lorryId, routeId, limit, from, to, startDate, endDate } = req.query;
    const where: any = {};
    if (status && typeof status === 'string' && status !== 'ALL') {
      where.status = status;
    }
    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId;
    }
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }
    const fromVal = (from || startDate) as string | undefined;
    const toVal = (to || endDate) as string | undefined;
    if (fromVal || toVal) {
      where.createdAt = {};
      if (fromVal) {
        where.createdAt.gte = new Date(fromVal);
      }
      if (toVal) {
        where.createdAt.lte = new Date(toVal);
      }
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } },
        allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } }
      },
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : undefined
    });

    res.json(orders.map(withBillingSplit));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single order
app.get('/api/orders/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const order = await prisma.order.findUniqueOrThrow({
      where: { id },
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } },
        allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } }
      }
    });
    // Whether the lorry trip this bill belongs to was already settled (the bill editor warns about it)
    const tripId = await loadingForMoment(prisma, order.lorryId, order.createdAt);
    const trip = tripId ? await prisma.lorryLoading.findUnique({ where: { id: tripId }, select: { status: true } }) : null;
    res.json({ ...withBillingSplit(order), tripSettled: trip?.status === 'SETTLED' });
  } catch (error: any) {
    res.status(404).json({ error: 'Order not found' });
  }
});

// Create counter POS order (Direct warehouse sale for Walk-in or direct customers)
app.post('/api/orders', async (req: Request, res: Response) => {
  const {
    orderNumber: clientOrderNumber,
    clientRef: rawClientRef,
    customerId,
    walkInName,
    walkInPhone,
    paperBillNumber,
    items,
    returnItems,
    notes,
    paymentStatus,
    paymentMethod,
    cashReceived,
    chequeNumber,
    bankName,
    chequeDate,
    lorryId,
    settlePreviousBills
  } = req.body;

  if (lorryId) {
    // Forward to lorry bill entry logic
    return res.redirect(307, `/api/lorries/${lorryId}/bills`);
  }

  if ((!Array.isArray(items) || items.length === 0) && (!Array.isArray(returnItems) || returnItems.length === 0)) {
    return res.status(400).json({ error: 'At least one bill item or return item is required for the bill.' });
  }
  const billClientRef = typeof rawClientRef === 'string' && rawClientRef.trim() ? rawClientRef.trim().slice(0, 64) : null;

  try {
    const trimmedClientOrderNumber = typeof clientOrderNumber === 'string' && clientOrderNumber.trim() ? clientOrderNumber.trim() : null;
    const existingOrder = await findAlreadySavedBill(billClientRef, trimmedClientOrderNumber);
    if (existingOrder) {
      return res.status(200).json(existingOrder);
    }
    const newOrder = await prisma.$transaction(async (tx) => {
      let customer;
      if (!customerId || customerId === 'walk-in' || customerId === 'WALK-IN') {
        customer = await tx.customer.findUnique({ where: { code: 'WALK-IN' } });
        if (!customer) {
          customer = await tx.customer.create({
            data: {
              code: 'WALK-IN',
              name: walkInName ? `Walk-in: ${walkInName.trim()}` : 'Walk-in Cash Customer',
              companyName: 'Counter Customer',
              phone: walkInPhone?.trim() || '—',
              deliveryAddress: 'Direct Warehouse Sales Counter',
              city: 'Warehouse Counter',
              pricingTier: 'STANDARD',
              discountPercentage: 0.0,
              creditLimit: 0,
              outstandingBalance: 0
            }
          });
        }
      } else {
        customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
      }

      let subtotal = 0;
      let totalBilledUnits = 0;
      let totalFreeUnits = 0;
      const orderItemsToCreate = [];

      if (Array.isArray(items)) {
        for (const item of items) {
          const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
          const qty = parseQty(item.quantity);
          const freeQty = parseQty(item.freeQuantity);
          const totalNeeded = roundQty(qty + freeQty);

          if (qty <= 0 && freeQty <= 0) continue;
          assertQtyAllowed(product, qty, freeQty);

          const availableRegular = product.currentStock;
          const availableFree = product.freeStock;
          const totalAvailable = availableRegular + availableFree;

          if (totalAvailable + QTY_EPS < totalNeeded) {
            throw new Error(
              `Insufficient warehouse stock for "${product.name}". Available: ${availableRegular} regular + ${availableFree} free (${totalAvailable} total), required: ${qty} sold + ${freeQty} free (${totalNeeded} total)`
            );
          }

          const itemUnitPrice = item.unitPrice !== undefined && !isNaN(parseFloat(item.unitPrice)) && parseFloat(item.unitPrice) >= 0
            ? parseFloat(item.unitPrice)
            : product.unitPrice;

          // Line total and invoice subtotal strictly reflect billed units; promotional free units cost Rs. 0.00
          const lineTotal = roundMoney(itemUnitPrice * qty);
          subtotal += lineTotal;
          totalBilledUnits += qty;
          totalFreeUnits += freeQty;

          orderItemsToCreate.push({
            productId: product.id,
            quantity: qty,
            freeQuantity: freeQty,
            unitPrice: itemUnitPrice,
            lineTotal
          });

          // Deduct from Warehouse Stock (Promotional free units consume freeStock first)
          const deductFromFree = Math.min(availableFree, freeQty);
          const freeRemainder = roundQty(freeQty - deductFromFree);
          const deductFromRegular = roundQty(qty + freeRemainder);

          await tx.product.update({
            where: { id: product.id },
            data: {
              currentStock: deductFromRegular > 0 ? { decrement: deductFromRegular } : undefined,
              freeStock: deductFromFree > 0 ? { decrement: deductFromFree } : undefined
            }
          });

          if (deductFromRegular > 0) {
            await tx.stockMovement.create({
              data: {
                productId: product.id,
                type: 'OUTBOUND',
                quantity: -deductFromRegular,
                isFreeIssue: false,
                notes: `Counter sales bill order (Regular stock)`
              }
            });
          }

          if (deductFromFree > 0) {
            await tx.stockMovement.create({
              data: {
                productId: product.id,
                type: 'OUTBOUND',
                quantity: -deductFromFree,
                isFreeIssue: true,
                notes: `Promotional free issue issued on counter sales (Cost: Rs. 0.00)`
              }
            });
          }
        }
      }

      if (orderItemsToCreate.length === 0 && (!Array.isArray(returnItems) || returnItems.length === 0)) {
        throw new Error('All bill item quantities are zero.');
      }

      // Process Returns & Damages
      let returnAmount = 0;
      const orderReturnsToCreate: any[] = [];
      if (Array.isArray(returnItems) && returnItems.length > 0) {
        for (const ret of returnItems) {
          const retQty = parseQty(ret.quantity);
          if (retQty <= 0) continue;

          const retProduct = await tx.product.findUniqueOrThrow({ where: { id: ret.productId } });
          assertQtyAllowed(retProduct, retQty);

          // Any warehouse item can be returned (customers may return items from older
          // paper bills issued before this system). When a matching bill exists, the
          // return value is attributed to the original billed rep.
          let sourceOrderId: string | null = null;
          let attributedLorryId: string | null = null;
          let attributedRepId: string | null = null;

          if (ret.sourceOrderId && typeof ret.sourceOrderId === 'string') {
            const explicitSource = await tx.order.findFirst({
              where: {
                id: ret.sourceOrderId,
                customerId: customer.id,
                status: { not: 'CANCELLED' }
              },
              select: { id: true, lorryId: true, repId: true }
            });
            if (explicitSource) {
              sourceOrderId = explicitSource.id;
              attributedLorryId = explicitSource.lorryId || null;
              attributedRepId = explicitSource.repId || null;
            }
          }

          if (!sourceOrderId) {
            const latestPurchase = await tx.orderItem.findFirst({
              where: {
                productId: retProduct.id,
                order: {
                  customerId: customer.id,
                  status: { not: 'CANCELLED' }
                }
              },
              include: {
                order: { select: { id: true, lorryId: true, repId: true } }
              },
              orderBy: { order: { createdAt: 'desc' } }
            });
            if (latestPurchase) {
              sourceOrderId = latestPurchase.orderId;
              attributedLorryId = latestPurchase.order.lorryId || null;
              attributedRepId = latestPurchase.order.repId || null;
            } else {
              attributedLorryId = req.body.lorryId || null;
            }
          }

          const retUnitPrice = ret.unitPrice !== undefined && !isNaN(parseFloat(ret.unitPrice)) && parseFloat(ret.unitPrice) >= 0
            ? parseFloat(ret.unitPrice)
            : retProduct.unitPrice;
          const retTotal = roundMoney(retQty * retUnitPrice);
          returnAmount += retTotal;
          const returnType = ret.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE';

          orderReturnsToCreate.push({
            createdAt: clientMoment(req.body.billedAt),
            productId: retProduct.id,
            quantity: retQty,
            unitPrice: retUnitPrice,
            total: retTotal,
            returnType,
            sourceOrderId,
            attributedLorryId,
            attributedRepId,
            reason: ret.reason?.trim() || (returnType === 'DAMAGE' ? 'Market return / Damaged / Expired' : 'Good condition return')
          });

          if (returnType === 'RESALE') {
            // Good condition items returned to inventory (warehouse stock)
            await tx.product.update({
              where: { id: retProduct.id },
              data: { currentStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Counter customer return in good condition (Bill #${paperBillNumber || 'Counter'})`
              }
            });
          } else {
            // Damaged/Expired items tracked in damageStock - never mixed into sellable stock
            await tx.product.update({
              where: { id: retProduct.id },
              data: { damageStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'DAMAGE_RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Counter customer return - Damaged/Expired (Bill #${paperBillNumber || 'Counter'}: ${ret.reason || 'Damage'})`
              }
            });
          }
        }
      }

      const reqDiscountAmount = req.body.discountAmount !== undefined ? parseFloat(req.body.discountAmount) : null;
      const reqDiscountPercent = req.body.discountPercentage !== undefined ? parseFloat(req.body.discountPercentage) : null;

      let discountAmount = 0;
      if (reqDiscountAmount !== null && !isNaN(reqDiscountAmount) && reqDiscountAmount >= 0) {
        discountAmount = reqDiscountAmount;
      } else if (reqDiscountPercent !== null && !isNaN(reqDiscountPercent) && reqDiscountPercent >= 0) {
        discountAmount = (subtotal * reqDiscountPercent) / 100;
      } else {
        const discountPercentage = customer.discountPercentage || 0;
        discountAmount = (subtotal * discountPercentage) / 100;
      }

      const netTotal = Math.max(0, subtotal - discountAmount - returnAmount);

      const isCheque = paymentMethod === 'CHEQUE';
      const rawPaid = parseFloat(cashReceived !== undefined && cashReceived !== '' ? cashReceived : (paymentMethod === 'CASH' ? netTotal : 0));
      const paidAmount = isCheque
        ? netTotal
        : Math.min(netTotal, Math.max(0, isNaN(rawPaid) ? 0 : rawPaid));
      const calculatedPaymentStatus = paymentStatus || (paidAmount >= netTotal ? 'PAID' : (paidAmount > 0 ? 'PARTIAL' : 'UNPAID'));
      const balanceAmount = Math.max(0, netTotal - paidAmount);

      const todayStr = localYmd(new Date()).replace(/-/g, '');
      // Bill numbers count up; if another bill already has this number, take the next free one in the series
      const orderNumber = await freeOrderNumber(tx, trimmedClientOrderNumber || `ORD-${todayStr}-0001`);

      const createdOrder = await tx.order.create({
        data: {
          createdAt: clientMoment(req.body.billedAt),
          orderNumber,
          clientRef: billClientRef,
          paperBillNumber: paperBillNumber?.trim() || null,
          customerId: customer.id,
          lorryId: req.body.lorryId || null,
          routeId: req.body.routeId || customer.routeId || null,
          status: 'DELIVERED',
          paymentStatus: calculatedPaymentStatus,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: isCheque ? (chequeNumber?.trim() || null) : null,
          bankName: isCheque ? (bankName?.trim() || null) : null,
          chequeDate: isCheque && chequeDate ? new Date(chequeDate) : (isCheque ? new Date() : null),
          subtotal,
          discountAmount,
          taxAmount: 0.0,
          returnAmount,
          netTotal,
          cashReceived: isCheque ? 0 : paidAmount,
          paidAmount,
          balanceAmount,
          notes: notes?.trim() || (walkInName ? `Walk-in: ${walkInName}` : 'Warehouse Direct Counter Sale'),
          items: {
            create: orderItemsToCreate
          },
          returns: {
            create: orderReturnsToCreate
          }
        } as any,
        include: {
          customer: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });

      // If paid by Cheque, create CustomerPayment for Cheque Management
      if (isCheque && netTotal > 0) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);
        const countTodayRcpt = await tx.customerPayment.count({
          where: { createdAt: { gte: startOfToday, lte: endOfToday } }
        });
        const rcptNum = `RCPT-${todayStr}-${(countTodayRcpt + 1).toString().padStart(4, '0')}`;

        const chqPayment = await tx.customerPayment.create({
          data: {
            receiptNumber: rcptNum,
            createdAt: clientMoment(req.body.billedAt),
            customerId: customer.id,
            amount: netTotal,
            paymentMethod: 'CHEQUE',
            chequeNumber: chequeNumber?.trim() || `CHQ-${createdOrder.orderNumber}`,
            bankName: bankName?.trim() || null,
            chequeDate: chequeDate ? new Date(chequeDate) : new Date(),
            chequeStatus: 'PENDING',
            notes: `Counter Cheque Payment for ${createdOrder.orderNumber}`,
            collectedBy: 'Warehouse Counter',
            lorryId: null
          } as any
        });

        await tx.billPaymentAllocation.create({
          data: {
            paymentId: chqPayment.id,
            orderId: createdOrder.id,
            amount: netTotal,
            notes: `Counter bill payment via Cheque #${chequeNumber?.trim() || 'N/A'}`
          }
        });
      }

      // Record Stock Movement Outbound
      for (const item of orderItemsToCreate) {
        const totalOut = item.quantity + (item.freeQuantity || 0);
        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'OUTBOUND',
            quantity: -totalOut,
            referenceId: createdOrder.orderNumber,
            notes: `Counter Sale ${createdOrder.orderNumber} to ${customer.name}${item.freeQuantity ? ` (${item.freeQuantity} free promo)` : ''}`
          }
        });
      }

      // If credit given and customer is an account holder
      if (customer.code !== 'WALK-IN') {
        if (calculatedPaymentStatus !== 'PAID') {
          const remainingCredit = balanceAmount;
          if (remainingCredit > 0) {
            await tx.customer.update({
              where: { id: customer.id },
              data: { outstandingBalance: { increment: remainingCredit } }
            });
          }
        } else if (returnAmount > (subtotal - discountAmount)) {
          const excessReturnCredit = returnAmount - Math.max(0, subtotal - discountAmount);
          if (excessReturnCredit > 0) {
            await tx.customer.update({
              where: { id: customer.id },
              data: { outstandingBalance: { decrement: excessReturnCredit } }
            });
          }
        }
      }

      // Settle previous bills if provided for warehouse direct customer
      const settledReceipts: any[] = [];
      if (Array.isArray(settlePreviousBills) && settlePreviousBills.length > 0 && customer.code !== 'WALK-IN') {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        for (const prevBill of settlePreviousBills) {
          const prevPayAmount = parseFloat(prevBill.amount);
          if (isNaN(prevPayAmount) || prevPayAmount <= 0) continue;

          const targetOrder = await tx.order.findUnique({ where: { id: prevBill.orderId } });
          if (!targetOrder) continue;

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0
            ? targetOrder.balanceAmount
            : Math.max(0, targetOrder.netTotal - currentPaid);
          const applyAmt = Math.min(prevPayAmount, currentBal);
          if (applyAmt <= 0) continue;

          const countTodayRcpt = await tx.customerPayment.count({
            where: { createdAt: { gte: startOfToday, lte: endOfToday } }
          });
          const rcptNum: string = `RCPT-${todayStr}-${(countTodayRcpt + settledReceipts.length + 1).toString().padStart(4, '0')}`;

          const paymentReceipt: any = await tx.customerPayment.create({
            data: {
              receiptNumber: rcptNum,
              createdAt: clientMoment(req.body.billedAt),
              customerId: customer.id,
              amount: applyAmt,
              paymentMethod: prevBill.paymentMethod || 'CASH',
              notes: `Cleared Previous Bill ${targetOrder.orderNumber} at Sales Counter`,
              collectedBy: 'Warehouse Counter'
            }
          });

          await tx.billPaymentAllocation.create({
            data: {
              paymentId: paymentReceipt.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Counter knock-off on ${orderNumber}`
            }
          });

          const updatedPaid = currentPaid + applyAmt;
          const updatedBal = Math.max(0, targetOrder.netTotal - updatedPaid);
          const updatedStatus = updatedBal <= 0 ? 'PAID' : 'PARTIAL';

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: updatedPaid,
              balanceAmount: updatedBal,
              cashReceived: updatedPaid,
              paymentStatus: updatedStatus
            }
          });

          await tx.customer.update({
            where: { id: customer.id },
            data: { outstandingBalance: { decrement: applyAmt } }
          });

          settledReceipts.push(paymentReceipt);
        }
      }

      await roundQtyNoise(tx);
      return {
        ...createdOrder,
        previousBillsSettled: settledReceipts
      };
    });

    res.status(201).json(newOrder);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update order status
// Admin-only bill edit: items, quantities, prices and discount.
// Stock, the active loading sheet and the customer's balance change by the difference only.
// Returns and payments on the bill are kept as they are.
app.put('/api/orders/:id/edit', async (req: Request, res: Response) => {
  const { id } = req.params;
  // paidAtBilling (optional): change how much was paid when the bill was made, i.e. switch Cash / Credit / Partial
  const { editedByUserId, items, discountAmount, discountPercentage, paperBillNumber, paidAtBilling } = req.body;

  try {
    const editor = typeof editedByUserId === 'string' && editedByUserId
      ? await prisma.user.findUnique({ where: { id: editedByUserId }, select: { id: true, fullName: true, role: true } })
      : null;
    if (!editor || editor.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only admins can edit bills.' });
    }
    if (!Array.isArray(items)) {
      return res.status(400).json({ error: 'Bill items are required.' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.order.findUniqueOrThrow({
        where: { id },
        include: { items: true, customer: true, lorry: true, allocations: { select: { id: true, amount: true, payment: { select: { chequeStatus: true } } } } }
      });
      if (existing.status === 'CANCELLED') throw new Error('Cancelled bills cannot be edited.');
      const wantsPaymentChange = paidAtBilling !== undefined && paidAtBilling !== null && paidAtBilling !== '';
      if (wantsPaymentChange && existing.paymentMethod === 'CHEQUE') {
        throw new Error('This bill was paid by cheque. Its payment cannot be switched to cash or credit here; void or bounce the cheque instead.');
      }

      // 1. New bill lines
      const newLines: { productId: string; quantity: number; freeQuantity: number; unitPrice: number; lineTotal: number }[] = [];
      const productNames = new Map<string, string>();
      for (const it of items) {
        const qty = parseQty(it.quantity);
        const freeQty = parseQty(it.freeQuantity);
        if (qty <= 0 && freeQty <= 0) continue;
        const product = await tx.product.findUniqueOrThrow({ where: { id: String(it.productId) } });
        assertQtyAllowed(product, qty, freeQty);
        productNames.set(product.id, product.name);
        const price = parseFloat(it.unitPrice);
        const unitPrice = Number.isFinite(price) && price >= 0 ? price : product.unitPrice;
        newLines.push({ productId: product.id, quantity: qty, freeQuantity: freeQty, unitPrice, lineTotal: Math.round(unitPrice * qty * 100) / 100 });
      }
      if (newLines.length === 0 && (existing.returnAmount || 0) <= 0) {
        throw new Error('A bill needs at least one item. To remove the whole bill, cancel it instead.');
      }

      // 2. Unit differences per product (sold + free)
      const diff = new Map<string, { oldSold: number; newSold: number; oldFree: number; newFree: number }>();
      const entry = (pid: string) => {
        if (!diff.has(pid)) diff.set(pid, { oldSold: 0, newSold: 0, oldFree: 0, newFree: 0 });
        return diff.get(pid)!;
      };
      existing.items.forEach(i => { const d = entry(i.productId); d.oldSold += i.quantity; d.oldFree += i.freeQuantity || 0; });
      newLines.forEach(i => { const d = entry(i.productId); d.newSold += i.quantity; d.newFree += i.freeQuantity; });

      // Loading sheet that this bill was made on (only if it is still open)
      let activeLoading = existing.lorryId
        ? await tx.lorryLoading.findFirst({
            where: { lorryId: existing.lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
            orderBy: { date: 'desc' },
            include: { items: true }
          })
        : null;
      if (activeLoading && existing.createdAt < activeLoading.createdAt) activeLoading = null;

      const billRef = existing.paperBillNumber || existing.orderNumber;
      for (const [productId, d] of diff) {
        const delta = roundQty((d.newSold + d.newFree) - (d.oldSold + d.oldFree));
        const name = productNames.get(productId)
          || (await tx.product.findUnique({ where: { id: productId }, select: { name: true } }))?.name
          || 'item';

        if (delta > 0) {
          // More units on the bill: take them from the lorry (lorry bills) or the warehouse
          if (existing.lorryId) {
            const ls = await tx.lorryStock.findUnique({
              where: { lorryId_productId: { lorryId: existing.lorryId, productId } }
            });
            const reg = ls?.quantity || 0;
            const free = ls?.freeQuantity || 0;
            if (reg + free + QTY_EPS < delta) {
              throw new Error(`Not enough stock on lorry ${existing.lorry?.vehicleNumber || ''} for "${name}": ${reg + free} available, edit needs ${delta} more.`);
            }
            const fromReg = Math.min(reg, delta);
            await tx.lorryStock.update({
              where: { lorryId_productId: { lorryId: existing.lorryId, productId } },
              data: {
                quantity: fromReg > 0 ? { decrement: fromReg } : undefined,
                freeQuantity: delta - fromReg > 0 ? { decrement: delta - fromReg } : undefined
              }
            });
          } else {
            const prod = await tx.product.findUniqueOrThrow({ where: { id: productId } });
            const reg = prod.currentStock || 0;
            const free = prod.freeStock || 0;
            if (reg + free + QTY_EPS < delta) {
              throw new Error(`Not enough warehouse stock for "${name}": ${reg + free} available, edit needs ${delta} more.`);
            }
            const fromReg = Math.min(reg, delta);
            await tx.product.update({
              where: { id: productId },
              data: {
                currentStock: fromReg > 0 ? { decrement: fromReg } : undefined,
                freeStock: delta - fromReg > 0 ? { decrement: delta - fromReg } : undefined
              }
            });
            await tx.stockMovement.create({
              data: { productId, type: 'OUTBOUND', quantity: -delta, referenceId: billRef, notes: `Bill #${billRef} edited: ${delta} more units` }
            });
          }
        } else if (delta < 0) {
          // Fewer units on the bill: put them back where they came from
          const back = -delta;
          if (existing.lorryId) {
            await tx.lorryStock.upsert({
              where: { lorryId_productId: { lorryId: existing.lorryId, productId } },
              update: { quantity: { increment: back } },
              create: { lorryId: existing.lorryId, productId, quantity: back }
            });
          } else {
            await tx.product.update({ where: { id: productId }, data: { currentStock: { increment: back } } });
            await tx.stockMovement.create({
              data: { productId, type: 'RETURN', quantity: back, referenceId: billRef, notes: `Bill #${billRef} edited: ${back} units back to stock` }
            });
          }
        }

        if (activeLoading) {
          const li = activeLoading.items.find(x => x.productId === productId);
          const soldDelta = roundQty(d.newSold - d.oldSold);
          const freeDelta = roundQty(d.newFree - d.oldFree);
          if (li && (soldDelta !== 0 || freeDelta !== 0)) {
            await tx.lorryLoadingItem.update({
              where: { id: li.id },
              data: { soldQty: { increment: soldDelta }, freeQty: { increment: freeDelta } }
            });
          }
        }
      }

      // 3. Totals
      const subtotal = Math.round(newLines.reduce((a, l) => a + l.lineTotal, 0) * 100) / 100;
      let discount = existing.discountAmount || 0;
      const reqAmount = discountAmount !== undefined && discountAmount !== null && discountAmount !== '' ? parseFloat(discountAmount) : NaN;
      const reqPct = discountPercentage !== undefined && discountPercentage !== null && discountPercentage !== '' ? parseFloat(discountPercentage) : NaN;
      if (Number.isFinite(reqAmount)) discount = reqAmount;
      else if (Number.isFinite(reqPct)) discount = (subtotal * Math.min(100, Math.max(0, reqPct))) / 100;
      discount = Math.round(Math.min(subtotal, Math.max(0, discount)) * 100) / 100;

      const returnAmount = existing.returnAmount || 0;
      const netTotal = Math.max(0, Math.round((subtotal - discount - returnAmount) * 100) / 100);
      // paidAmount follows every later payment (and bounces); cashReceived is only a fallback for old bills
      const oldPaid = (existing.paidAmount || 0) > 0 || existing.allocations.length > 0 ? (existing.paidAmount || 0) : (existing.cashReceived || 0);
      let paid = oldPaid;

      // Payment switch (Cash / Credit / Partial): set what was paid at billing; later collections stay as they are
      let paymentMethod = existing.paymentMethod;
      let cashReceived = existing.cashReceived;
      let paymentNote = '';
      if (wantsPaymentChange) {
        const wanted = parseFloat(paidAtBilling);
        if (!Number.isFinite(wanted) || wanted < 0) throw new Error('Enter a valid amount paid on the bill.');
        const later = roundMoney(existing.allocations.filter(a => a.payment?.chequeStatus !== 'BOUNCED').reduce((s, a) => s + (a.amount || 0), 0));
        const maxAtBilling = roundMoney(Math.max(0, netTotal - later));
        if (wanted > maxAtBilling + 0.009) {
          throw new Error(later > 0
            ? `Rs. ${later.toFixed(2)} was already collected on this bill later, so at most Rs. ${maxAtBilling.toFixed(2)} can be paid on the bill itself.`
            : `The amount paid on the bill cannot be more than its total (Rs. ${netTotal.toFixed(2)}).`);
        }
        const atBilling = roundMoney(Math.min(wanted, maxAtBilling));
        if (existing.customer?.code === 'WALK-IN' && atBilling < maxAtBilling - 0.009) {
          throw new Error('Walk-in bills must be fully paid. Choose a registered customer to give credit.');
        }
        const oldAtBilling = splitBillAtBilling({ ...existing, allocations: existing.allocations }).paid;
        paid = roundMoney(atBilling + later);
        cashReceived = paid;
        paymentMethod = atBilling <= 0.009 ? 'CREDIT' : (atBilling >= netTotal - 0.009 ? 'CASH' : 'PARTIAL');
        const label = (m: string | null, amt: number) => (m === 'CREDIT' ? 'Credit' : m === 'PARTIAL' ? `Partial (Rs. ${amt.toFixed(2)} paid)` : `Cash (Rs. ${amt.toFixed(2)})`);
        if (paymentMethod !== existing.paymentMethod || Math.abs(atBilling - oldAtBilling) > 0.009) {
          paymentNote = `; payment ${label(existing.paymentMethod, oldAtBilling)} → ${label(paymentMethod, atBilling)}`;
        }
      }

      const oldBalance = existing.balanceAmount > 0 ? existing.balanceAmount : Math.max(0, existing.netTotal - oldPaid);
      const newBalance = Math.max(0, netTotal - paid);
      const oldExcess = Math.max(0, oldPaid - existing.netTotal);
      const newExcess = Math.max(0, paid - netTotal);
      const outstandingDelta = (newBalance - oldBalance) - (newExcess - oldExcess);

      if (Math.abs(outstandingDelta) > 0.009 && existing.customer?.code !== 'WALK-IN') {
        await tx.customer.update({
          where: { id: existing.customerId },
          data: { outstandingBalance: { increment: outstandingDelta } }
        });
      }

      if (activeLoading && Math.abs(netTotal - existing.netTotal) > 0.009) {
        await tx.lorryLoading.update({
          where: { id: activeLoading.id },
          data: { totalSalesAmount: { increment: netTotal - existing.netTotal } }
        });
      }

      const paymentStatus = newBalance <= 0.009 ? 'PAID' : (paid > 0 ? 'PARTIAL' : 'UNPAID');
      const stamp = new Date().toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' });
      const auditNote = `[Edited by ${editor.fullName} on ${stamp}: Rs. ${existing.netTotal.toFixed(2)} → Rs. ${netTotal.toFixed(2)}${paymentNote}]`;

      await tx.orderItem.deleteMany({ where: { orderId: id } });
      await roundQtyNoise(tx);
      const editedOrder = await tx.order.update({
        where: { id },
        data: {
          paperBillNumber: typeof paperBillNumber === 'string' ? (paperBillNumber.trim() || null) : undefined,
          subtotal,
          discountAmount: discount,
          netTotal,
          balanceAmount: newBalance,
          paymentStatus,
          ...(wantsPaymentChange ? { paymentMethod, paidAmount: paid, cashReceived } : {}),
          notes: [existing.notes, auditNote].filter(Boolean).join('\n'),
          items: { create: newLines }
        },
        include: {
          customer: true,
          lorry: true,
          route: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });
      await syncLoadingTotals(tx, await loadingForMoment(tx, existing.lorryId, existing.createdAt));
      return editedOrder;
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.patch('/api/orders/:id/status', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { status } = req.body;

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.order.findUniqueOrThrow({
        where: { id },
        include: { items: true, customer: true, returns: true, allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } } }
      });

      if (status === 'CANCELLED' && existing.status !== 'CANCELLED') {
        // Returns taken on this bill are void too: take the goods back out of stock
        for (const ret of existing.returns) {
          const isResale = ret.returnType === 'RESALE';
          await tx.product.update({
            where: { id: ret.productId },
            data: isResale ? { currentStock: { decrement: ret.quantity } } : { damageStock: { decrement: ret.quantity } }
          });
          await tx.stockMovement.create({
            data: {
              productId: ret.productId,
              type: 'ADJUSTMENT',
              quantity: -ret.quantity,
              referenceId: existing.orderNumber,
              notes: `Bill ${existing.paperBillNumber || existing.orderNumber} cancelled; ${isResale ? 'good' : 'damaged'} return reversed`
            }
          });
        }
        for (const item of existing.items) {
          const restoreQty = item.quantity + (item.freeQuantity || 0);

          // If order was from lorry, return to lorry or warehouse
          if (existing.lorryId) {
            await tx.lorryStock.upsert({
              where: {
                lorryId_productId: {
                  lorryId: existing.lorryId,
                  productId: item.productId
                }
              },
              update: { quantity: { increment: restoreQty } },
              create: {
                lorryId: existing.lorryId,
                productId: item.productId,
                quantity: restoreQty
              }
            });
          } else {
            await tx.product.update({
              where: { id: item.productId },
              data: { currentStock: { increment: restoreQty } }
            });
          }

          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'RETURN',
              quantity: restoreQty,
              referenceId: existing.orderNumber,
              notes: `Order cancelled; stock restored (${item.quantity} sold${item.freeQuantity ? ` + ${item.freeQuantity} free promo` : ''})`
            }
          });
        }

        // Undo exactly what this bill did to the customer's balance when it was made: the credit it
        // added, less any excess return credit it gave. Payments made on it later stay with the customer
        // as credit. (Was: only the part still unpaid, so a later payment on a cancelled bill vanished.)
        const atBillingCredit = splitBillAtBilling(existing as any).credit;
        const excessReturnCredit = Math.max(0, (existing.returnAmount || 0) - Math.max(0, (existing.subtotal || 0) - (existing.discountAmount || 0)));
        const balanceEffect = roundMoney(atBillingCredit - excessReturnCredit);

        // A cheque bill's own cheque receipt is void with the bill (it never changed the balance)
        if (existing.paymentMethod === 'CHEQUE') {
          const chequeReceipts = await tx.customerPayment.findMany({
            where: { paymentMethod: 'CHEQUE', allocations: { some: { orderId: existing.id } } },
            include: { allocations: { select: { orderId: true, order: { select: { paymentMethod: true, createdAt: true } } } } }
          });
          for (const p of chequeReceipts) {
            if (!isBillTimeCheque(p) || p.allocations.some(a => a.orderId !== existing.id)) continue;
            // A bounced bill cheque had put the bill back on the balance: take that off too
            if ((p as any).chequeStatus === 'BOUNCED' && existing.customer.code !== 'WALK-IN') {
              await tx.customer.update({ where: { id: existing.customerId }, data: { outstandingBalance: { decrement: p.amount } } });
            }
            await tx.billPaymentAllocation.deleteMany({ where: { paymentId: p.id } });
            await tx.customerPayment.delete({ where: { id: p.id } });
          }
        }

        if (Math.abs(balanceEffect) > 0.009 && existing.customer.code !== 'WALK-IN') {
          await tx.customer.update({
            where: { id: existing.customerId },
            data: { outstandingBalance: { decrement: balanceEffect } }
          });
        }
      }

      await roundQtyNoise(tx);
      const statusOrder = await tx.order.update({
        where: { id },
        data: {
          status,
          deliveredAt: status === 'DELIVERED' ? new Date() : existing.deliveredAt
        },
        include: { customer: true, lorry: true, route: true, items: { include: { product: true } } }
      });
      // Cancelling a lorry bill takes it off that trip's loading sheet (sold units, sales, cash, credit)
      if (status === 'CANCELLED' && existing.lorryId) {
        await syncLoadingTotals(tx, await loadingForMoment(tx, existing.lorryId, existing.createdAt));
      }
      return statusOrder;
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 8. REPORTING & ANALYTICS (LORRY PERFORMANCE, ROUTES, CASH)
// ========================================================

// Dashboard statistics with date range support
app.get('/api/reports/dashboard-stats', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));
    const periodDayCount = rangeDays(startDate, endDate);

    const [periodOrders, allProducts, customerBalances, lorries, periodExpenses, customerPaymentsPeriod, reps] = await Promise.all([
      prisma.order.findMany({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { customer: true, lorry: true, route: true, allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } } },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.product.findMany({
        include: { lorryStocks: true }
      }),
      prisma.customer.aggregate({
        _sum: { outstandingBalance: true }
      }),
      prisma.lorry.findMany({
        include: {
          route: true,
          lorryStocks: true,
          loadings: {
            where: {
              date: {
                gte: startDate,
                lte: endDate
              }
            },
            include: { items: true, expenses: true }
          }
        }
      }),
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        }
      }),
      prisma.customerPayment.findMany({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { allocations: { select: { amount: true, order: { select: { paymentMethod: true, createdAt: true } } } } }
      }),
      prisma.user.findMany({
        where: { role: 'REP' },
        include: {
          lorry: { include: { route: true } }
        },
        orderBy: { fullName: 'asc' }
      })
    ]);

    const lowStockProducts = (allProducts as any[]).filter((p: any) => p.currentStock <= p.minStockAlert);
    const validOrders = (periodOrders as any[]).filter((o: any) => o.status !== 'CANCELLED');
    const revenueToday = validOrders.reduce((acc: number, order: any) => acc + order.netTotal, 0);
    // Cash taken on the bill itself. Later collections also raise cashReceived, but those are already
    // counted in directCashCollections, so using cashReceived here counted them twice.
    const orderCashToday = roundMoney(validOrders.reduce((acc: number, order: any) => acc + billTimeCash(order), 0));
    const directCashCollections = (customerPaymentsPeriod || [])
      .filter((p: any) => p.paymentMethod === 'CASH' || !p.paymentMethod)
      .reduce((acc: number, p: any) => acc + p.amount, 0);
    const cashToday = orderCashToday + directCashCollections;
    const chequesToday = validOrders.filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, order: any) => acc + order.netTotal, 0);
    const creditToday = validOrders.reduce((acc: number, order: any) => {
      if (order.paymentMethod === 'CHEQUE') return acc;
      return acc + (order.balanceAmount !== undefined ? order.balanceAmount : Math.max(0, order.netTotal - (order.cashReceived || 0)));
    }, 0);
    const expensesToday = (periodExpenses as any[]).reduce((acc: number, exp: any) => acc + exp.amount, 0);
    const netProfitToday = revenueToday - expensesToday;
    // Money collected on old dues: not a cheque bill's own cheque (counted with the bill) or a bounced cheque
    const duesPayments = (customerPaymentsPeriod || []).filter((p: any) => p.chequeStatus !== 'BOUNCED' && !isBillTimeCheque(p));
    const creditCollectionsToday = roundMoney(duesPayments.reduce((acc: number, p: any) => acc + p.amount, 0));

    // Sales Reps live performance breakdown

    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const [mtdOrders, periodReturns, mtdReturns] = await Promise.all([
      prisma.order.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          status: { not: 'CANCELLED' }
        },
        select: {
          id: true,
          lorryId: true,
          repId: true,
          subtotal: true,
          discountAmount: true,
          netTotal: true
        }
      }),
      prisma.orderReturn.findMany({
        where: {
          createdAt: { gte: startDate, lte: endDate },
          order: { status: { not: 'CANCELLED' } }
        },
        select: {
          total: true,
          attributedLorryId: true,
          attributedRepId: true,
          order: { select: { lorryId: true } }
        }
      }),
      prisma.orderReturn.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          order: { status: { not: 'CANCELLED' } }
        },
        select: {
          total: true,
          attributedLorryId: true,
          attributedRepId: true,
          order: { select: { lorryId: true } }
        }
      })
    ]);

    // Lorry fleet status breakdown
    const fleetStatus = (lorries as any[]).map((l: any) => {
      const activeLoading = [...(l.loadings || [])].sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime())[0];
      const floatingStockUnits = (l.lorryStocks || []).reduce((a: number, b: any) => a + b.quantity, 0);
      const lorryExpenses = (periodExpenses as any[]).filter((e: any) => e.lorryId === l.id);
      const todayExpenses = lorryExpenses.reduce((acc: number, e: any) => acc + e.amount, 0);
      // Period sales = this lorry's bills in the period (after discounts) minus returns credited to it.
      // Same basis as the rep tiles, so the two always agree.
      const lorryGross = validOrders.filter((o: any) => o.lorryId === l.id)
        .reduce((acc: number, o: any) => acc + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
      const lorryReturns = (periodReturns as any[])
        .filter((ret: any) => (ret.attributedLorryId || ret.order?.lorryId) === l.id)
        .reduce((acc: number, ret: any) => acc + (ret.total || 0), 0);
      const lorryPeriodSales = roundMoney(Math.max(0, lorryGross - lorryReturns));

      return {
        id: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || 'Unassigned',
        status: activeLoading ? (activeLoading.status === 'SETTLED' ? 'SETTLED' : 'ACTIVE') : 'READY_TO_LOAD',
        floatingStockUnits,
        todaySales: lorryPeriodSales,
        todayCash: activeLoading?.cashCollected || 0,
        todayExpenses
      };
    });

    const repLiveStatus = (reps as any[]).map((r: any) => {
      const repOrdersToday = validOrders.filter((o: any) => orderBelongsToRep(o, r));
      const repPaymentsToday = duesPayments.filter((p: any) => !!r.lorryId && p.lorryId === r.lorryId);
      const grossTodaySales = repOrdersToday.reduce((acc: number, o: any) => acc + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
      const todayReturnsDeducted = (periodReturns as any[])
        .filter((ret: any) => returnBelongsToRep(ret, r))
        .reduce((acc: number, ret: any) => acc + (ret.total || 0), 0);
      const todaySales = Math.max(0, grossTodaySales - todayReturnsDeducted);
      const orderCash = repOrdersToday.reduce((acc: number, o: any) => acc + billTimeCash(o), 0);
      const directCash = repPaymentsToday
        .filter((p: any) => p.paymentMethod === 'CASH' || !p.paymentMethod)
        .reduce((acc: number, p: any) => acc + p.amount, 0);
      const todayCash = orderCash + directCash;
      const todayCollections = repPaymentsToday.reduce((acc: number, p: any) => acc + p.amount, 0);
      const todayCheque = repOrdersToday.filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, o: any) => acc + o.netTotal, 0);
      const todayCredit = repOrdersToday.reduce((acc: number, o: any) => {
        if (o.paymentMethod === 'CHEQUE') return acc;
        return acc + (o.balanceAmount !== undefined ? o.balanceAmount : Math.max(0, o.netTotal - (o.cashReceived || 0)));
      }, 0);
      const todayBillsCount = repOrdersToday.length;

      const repMtdOrders = (mtdOrders as any[]).filter((o: any) => orderBelongsToRep(o, r));
      const grossMtdSales = repMtdOrders.reduce((acc: number, o: any) => acc + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
      const mtdReturnsDeducted = (mtdReturns as any[])
        .filter((ret: any) => returnBelongsToRep(ret, r))
        .reduce((acc: number, ret: any) => acc + (ret.total || 0), 0);
      const monthToDateSales = Math.max(0, grossMtdSales - mtdReturnsDeducted);

      const dailyTarget = r.dailyTarget || 20000;
      const monthlyTarget = r.monthlyTarget || 500000;
      // A week or month range is measured against the daily target x days, not one day's target
      const periodTarget = dailyTarget * periodDayCount;
      const dailyAchievementPercentage = periodTarget > 0 ? Math.round((todaySales / periodTarget) * 100) : 0;
      const monthlyAchievementPercentage = monthlyTarget > 0 ? Math.round((monthToDateSales / monthlyTarget) * 100) : 0;

      return {
        id: r.id,
        fullName: r.fullName,
        phone: r.phone,
        status: r.status as 'ACTIVE' | 'INACTIVE',
        vehicleNumber: r.lorry?.vehicleNumber || null,
        driverName: r.lorry?.driverName || null,
        routeName: r.lorry?.route?.name || 'Assigned Route',
        todaySales,
        todayCash,
        todayCollections,
        todayCredit,
        todayCheque,
        todayBillsCount,
        dailyTarget,
        periodTarget,
        periodDays: periodDayCount,
        dailyAchievementPercentage,
        monthlyTarget,
        monthToDateSales,
        monthlyAchievementPercentage
      };
    });

    res.json({
      revenueToday,
      cashToday,
      orderCashToday,
      directCashCollections,
      creditToday,
      chequesToday,
      expensesToday,
      netProfitToday,
      creditCollectionsToday,
      ordersTodayCount: validOrders.length,
      lowStockCount: lowStockProducts.length,
      totalOutstanding: customerBalances._sum.outstandingBalance || 0,
      fleetStatus,
      repLiveStatus,
      recentOrders: periodOrders.slice(0, 15),
      lowStockItems: lowStockProducts.slice(0, 5),
      period: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ---- Trip money for loading sheets ----
// A loading's trip runs from its loading time until the same lorry's next loading.
// Bill value is split the way it was settled when the bill was made: later collections raise
// paidAmount/cashReceived and add allocations, so those are taken back out.
// paidAmount is kept in step with every later payment (raised on allocation, lowered when a payment is
// voided or its cheque bounces). So paid-at-billing = paidAmount less the later payments still standing.
// A bounced cheque was already taken back out of paidAmount, so it must not be subtracted again.
// (cashReceived is not reliable here: it is not lowered when a cheque bounces.)
const splitBillAtBilling = (o: { netTotal: number | null; paidAmount: number | null; cashReceived: number | null; paymentMethod: string | null; allocations: { amount: number; payment?: { chequeStatus: string | null } | null }[] }) => {
  const net = o.netTotal || 0;
  if (o.paymentMethod === 'CHEQUE') return { paid: net, credit: 0 };
  const allocs = o.allocations || [];
  const base = (o.paidAmount || 0) > 0 || allocs.length > 0 ? (o.paidAmount || 0) : (o.cashReceived || 0);
  const later = allocs.filter(a => a.payment?.chequeStatus !== 'BOUNCED').reduce((s, a) => s + (a.amount || 0), 0);
  const paid = roundMoney(Math.min(net, Math.max(0, Math.min(net, base) - later)));
  return { paid, credit: roundMoney(Math.max(0, net - paid)) };
};

// ---- Loading sheet figures, rebuilt from the real bills and payments ----
// The sheet's running counters (sales, cash, credit, units sold) used to be bumped only when a bill
// or payment was created, so cancelled/edited bills and voided payments left them wrong. These rebuild
// them from the trip's actual records.
// Cash paid on a bill when it was made (cheque bills: none). cashReceived alone also grows when the
// customer pays the bill later, which turned later collections into "cash sales".
const billTimeCash = (o: any) => (o.paymentMethod === 'CHEQUE' ? 0 : splitBillAtBilling({ ...o, allocations: o.allocations || [] }).paid);

// Bill value settled on the bill itself (cash or cheque) vs left on credit, as at billing time.
const billTimePaid = (o: any) => splitBillAtBilling({ ...o, allocations: o.allocations || [] }).paid;
const billTimeCredit = (o: any) => splitBillAtBilling({ ...o, allocations: o.allocations || [] }).credit;

// Number of calendar days a from/to range covers (a daily target is multiplied by this).
const rangeDays = (from: unknown, to: unknown) => {
  if (!from || !to) return 1;
  const ms = new Date(String(to)).getTime() - new Date(String(from)).getTime();
  return Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 86400000)) : 1;
};

// The cheque receipt written when a bill itself is paid by cheque. It is part of that bill, not a
// collection of old dues, so collection totals leave it out.
const isBillTimeCheque = (p: any) =>
  p.paymentMethod === 'CHEQUE' &&
  Array.isArray(p.allocations) && p.allocations.length > 0 &&
  p.allocations.every((a: any) => a.order?.paymentMethod === 'CHEQUE' &&
    Math.abs(new Date(a.order.createdAt).getTime() - new Date(p.createdAt).getTime()) < 10 * 60 * 1000);

// How a bill was settled when it was made: cash taken, paid (cash or cheque) and left on credit.
// Later collections raise cashReceived/paidAmount, so screens summing those mixed them in.
const withBillingSplit = (o: any) => {
  const { allocations, ...rest } = o;
  const split = splitBillAtBilling({ ...o, allocations: allocations || [] });
  return {
    ...rest,
    paidAtBilling: split.paid,
    cashAtBilling: o.paymentMethod === 'CHEQUE' ? 0 : split.paid,
    creditAtBilling: split.credit,
    // Collections made on this bill after it was billed (bounced cheques left out)
    paidLater: roundMoney((allocations || []).filter((a: any) => a.payment?.chequeStatus !== 'BOUNCED').reduce((s: number, a: any) => s + (a.amount || 0), 0))
  };
};

async function computeLoadingTotals(db: any, loadingId: string) {
  const ld = await db.lorryLoading.findUnique({ where: { id: loadingId }, select: { id: true, lorryId: true, date: true } });
  if (!ld) return null;
  const next = await db.lorryLoading.findFirst({
    where: { lorryId: ld.lorryId, date: { gt: ld.date } }, orderBy: { date: 'asc' }, select: { date: true }
  });
  const createdAt = next ? { gte: ld.date, lt: next.date } : { gte: ld.date };
  const [orders, cashPays] = await Promise.all([
    db.order.findMany({
      where: { lorryId: ld.lorryId, status: { not: 'CANCELLED' }, createdAt },
      select: {
        netTotal: true, paidAmount: true, cashReceived: true, paymentMethod: true,
        allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } },
        items: { select: { productId: true, quantity: true, freeQuantity: true } }
      }
    }),
    db.customerPayment.findMany({
      where: { lorryId: ld.lorryId, createdAt, paymentMethod: 'CASH' },
      select: { amount: true }
    })
  ]);
  let sales = 0, credit = 0, cashOnBills = 0, sold = 0, free = 0;
  const perProduct = new Map<string, { sold: number; free: number }>();
  for (const o of orders as any[]) {
    const split = splitBillAtBilling(o);
    sales += o.netTotal || 0;
    credit += split.credit;
    if (o.paymentMethod !== 'CHEQUE') cashOnBills += split.paid;
    for (const it of o.items) {
      sold += it.quantity || 0;
      free += it.freeQuantity || 0;
      const p = perProduct.get(it.productId) || { sold: 0, free: 0 };
      p.sold += it.quantity || 0;
      p.free += it.freeQuantity || 0;
      perProduct.set(it.productId, p);
    }
  }
  const cashDues = (cashPays as any[]).reduce((a, p) => a + (p.amount || 0), 0);
  return {
    bills: (orders as any[]).length,
    totalSalesAmount: roundMoney(sales),
    creditGiven: roundMoney(credit),
    cashOnBills: roundMoney(cashOnBills),
    chequeOnBills: roundMoney(Math.max(0, sales - credit - cashOnBills)),
    cashDues: roundMoney(cashDues),
    cashCollected: roundMoney(cashOnBills + cashDues),
    totalSoldItems: roundQty(sold),
    totalFreeItems: roundQty(free),
    perProduct
  };
}

// Write the rebuilt figures onto an open loading sheet (settled sheets keep the cash handed over).
async function syncLoadingTotals(db: any, loadingId: string | null | undefined) {
  if (!loadingId) return;
  const ld = await db.lorryLoading.findUnique({ where: { id: loadingId }, select: { status: true, items: { select: { id: true, productId: true, soldQty: true, freeQty: true } } } });
  if (!ld) return;
  const t = await computeLoadingTotals(db, loadingId);
  if (!t) return;
  const settled = ld.status === 'SETTLED';
  await db.lorryLoading.update({
    where: { id: loadingId },
    data: {
      totalSalesAmount: t.totalSalesAmount,
      creditGiven: t.creditGiven,
      totalSoldItems: t.totalSoldItems,
      totalFreeItems: t.totalFreeItems,
      ...(settled ? {} : { cashCollected: t.cashCollected })
    }
  });
  if (settled) return;
  for (const li of ld.items) {
    const p = t.perProduct.get(li.productId) || { sold: 0, free: 0 };
    const soldQty = roundQty(p.sold), freeQty = roundQty(p.free);
    if (Math.abs(soldQty - (li.soldQty || 0)) > QTY_EPS || Math.abs(freeQty - (li.freeQty || 0)) > QTY_EPS) {
      await db.lorryLoadingItem.update({ where: { id: li.id }, data: { soldQty, freeQty } });
    }
  }
}

// The loading sheet whose trip covers a moment for a lorry (the latest one loaded at or before it).
// Older versions opened a new gate pass on every loading. Join each lorry's open gate passes made since
// its last settlement into the first one, so one settlement clears the trip. Safe to run on every start.
async function mergeOpenLoadings() {
  const lorries = await prisma.lorryLoading.groupBy({
    by: ['lorryId'], where: { status: { in: ['LOADED', 'IN_TRANSIT'] } }, _count: { _all: true }
  });
  for (const g of lorries) {
    if ((g._count?._all || 0) < 2) continue;
    try {
      await prisma.$transaction(async (tx) => {
        const lastSettled = await tx.lorryLoading.findFirst({
          where: { lorryId: g.lorryId, status: 'SETTLED' }, orderBy: { date: 'desc' }, select: { date: true }
        });
        const opens = await tx.lorryLoading.findMany({
          where: { lorryId: g.lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] }, ...(lastSettled ? { date: { gt: lastSettled.date } } : {}) },
          orderBy: { date: 'asc' },
          include: { items: true }
        });
        if (opens.length < 2) return;
        const [keep, ...others] = opens;
        const keepLines = new Map(keep.items.map(i => [i.productId, i.id]));
        const qtyFields = ['loadedQty', 'loadedFreeQty', 'transferredOutQty', 'transferredOutFreeQty', 'transferredInQty', 'transferredInFreeQty',
          'carriedInQty', 'carriedInFreeQty', 'carriedOutQty', 'carriedOutFreeQty',
          'soldQty', 'freeQty', 'returnedQty', 'returnedFreeQty', 'discrepancyQty'] as const;
        let loaded = keep.totalLoadedItems || 0;
        const merged: string[] = [];
        for (const o of others) {
          for (const it of o.items) {
            const keepLineId = keepLines.get(it.productId);
            if (keepLineId) {
              const data: any = {};
              for (const fld of qtyFields) if ((it as any)[fld]) data[fld] = { increment: (it as any)[fld] };
              await tx.lorryLoadingItem.update({ where: { id: keepLineId }, data });
              await tx.lorryLoadingItem.delete({ where: { id: it.id } });
            } else {
              await tx.lorryLoadingItem.update({ where: { id: it.id }, data: { loadingId: keep.id } });
              keepLines.set(it.productId, it.id);
            }
          }
          await tx.expense.updateMany({ where: { loadingId: o.id }, data: { loadingId: keep.id } });
          await tx.lorryTransfer.updateMany({ where: { fromLoadingId: o.id }, data: { fromLoadingId: keep.id } });
          await tx.lorryTransfer.updateMany({ where: { toLoadingId: o.id }, data: { toLoadingId: keep.id } });
          await tx.stockMovement.updateMany({ where: { referenceId: o.loadingNumber }, data: { referenceId: keep.loadingNumber } });
          loaded += o.totalLoadedItems || 0;
          merged.push(o.loadingNumber);
          await tx.lorryLoading.delete({ where: { id: o.id } });
        }
        await tx.lorryLoading.update({
          where: { id: keep.id },
          data: {
            totalLoadedItems: roundQty(loaded),
            notes: [keep.notes, `[Merged gate passes ${merged.join(', ')} into this one]`].filter(Boolean).join('\n')
          }
        });
        await roundQtyNoise(tx);
        await syncLoadingTotals(tx, keep.id);
        console.log(`[Gate Pass] Lorry ${g.lorryId}: merged ${merged.join(', ')} into ${keep.loadingNumber}`);
      });
    } catch (err) {
      console.error(`[Gate Pass] Merge failed for lorry ${g.lorryId}:`, err);
    }
  }
}

async function loadingForMoment(db: any, lorryId: string | null | undefined, at: Date) {
  if (!lorryId) return null;
  const ld = await db.lorryLoading.findFirst({
    where: { lorryId, date: { lte: at } }, orderBy: { date: 'desc' }, select: { id: true }
  });
  return ld?.id || null;
}

async function loadTripMoney(loads: { id: string; lorryId: string; date: Date }[]) {
  const result = new Map<string, { tripEnd: Date | null; billsCount: number; totalSales: number; paidOnBills: number; creditSales: number; duesCollected: number; soldItems: number; freeItems: number }>();
  if (loads.length === 0) return result;
  const lorryIds = [...new Set(loads.map(l => l.lorryId))];
  const since = new Date(Math.min(...loads.map(l => new Date(l.date).getTime())));
  const [allLoads, orders, payments] = await Promise.all([
    prisma.lorryLoading.findMany({ where: { lorryId: { in: lorryIds }, date: { gte: since } }, select: { id: true, lorryId: true, date: true }, orderBy: { date: 'asc' } }),
    prisma.order.findMany({
      where: { lorryId: { in: lorryIds }, status: { not: 'CANCELLED' }, createdAt: { gte: since } },
      select: { id: true, lorryId: true, createdAt: true, netTotal: true, paidAmount: true, cashReceived: true, paymentMethod: true, allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } }, items: { select: { quantity: true, freeQuantity: true } } }
    }),
    prisma.customerPayment.findMany({
      where: { lorryId: { in: lorryIds }, createdAt: { gte: since } },
      select: { lorryId: true, createdAt: true, amount: true, paymentMethod: true, chequeStatus: true, allocations: { select: { orderId: true } } }
    })
  ]);
  const chequeBillIds = new Set(orders.filter(o => o.paymentMethod === 'CHEQUE').map(o => o.id));

  for (const load of loads) {
    const start = new Date(load.date).getTime();
    const next = allLoads.find(x => x.lorryId === load.lorryId && new Date(x.date).getTime() > start);
    const end = next ? new Date(next.date).getTime() : Infinity;
    const inTrip = (d: Date, lorryId: string | null) => lorryId === load.lorryId && new Date(d).getTime() >= start && new Date(d).getTime() < end;

    const tripBills = orders.filter(o => inTrip(o.createdAt, o.lorryId));
    let totalSales = 0, paidOnBills = 0, creditSales = 0, soldItems = 0, freeItems = 0;
    for (const o of tripBills) {
      const split = splitBillAtBilling(o);
      for (const it of o.items) { soldItems += it.quantity || 0; freeItems += it.freeQuantity || 0; }
      totalSales += o.netTotal || 0;
      paidOnBills += split.paid;
      creditSales += split.credit;
    }
    // Money collected for earlier bills on this trip (cheques taken on the bill itself are not dues)
    const duesCollected = payments
      .filter(p => inTrip(p.createdAt, p.lorryId) && p.chequeStatus !== 'BOUNCED')
      .filter(p => !(p.paymentMethod === 'CHEQUE' && p.allocations.length > 0 && p.allocations.every(a => chequeBillIds.has(a.orderId))))
      .reduce((s, p) => s + (p.amount || 0), 0);

    result.set(load.id, {
      tripEnd: next ? next.date : null,
      billsCount: tripBills.length,
      totalSales: roundMoney(totalSales),
      paidOnBills: roundMoney(paidOnBills),
      creditSales: roundMoney(creditSales),
      duesCollected: roundMoney(duesCollected),
      soldItems: roundQty(soldItems),
      freeItems: roundQty(freeItems)
    });
  }
  return result;
}

// Lorry Performance & Settlement Report with date filtering
app.get('/api/reports/lorry-performance', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const loadingWhere: any = {};
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      const gte = from ? new Date(from as string) : undefined;
      const lte = to ? new Date(to as string) : undefined;
      loadingWhere.date = { gte, lte };
      orderWhere.createdAt = { gte, lte };
    }

    const [loadings, lorries] = await Promise.all([
      prisma.lorryLoading.findMany({
        where: loadingWhere,
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        },
        orderBy: { createdAt: 'desc' },
        // Only cap the unfiltered view; a date range must include every loading or the totals are short
        ...(from || to ? {} : { take: 300 })
      }),
      prisma.lorry.findMany({
        include: { route: true },
        orderBy: { vehicleNumber: 'asc' }
      })
    ]);

    // Each loading's money comes from its own trip: from the loading until the same lorry's next
    // loading. (Matching by calendar day gave every loading of a lorry that day the whole day's bills.)
    const trips = await loadTripMoney(loadings.map(l => ({ id: l.id, lorryId: l.lorryId, date: l.date })));

    const enrichedLoadings = loadings.map(load => {
      const t = trips.get(load.id)!;
      return {
        ...load,
        tripEnd: t.tripEnd,
        billsCount: t.billsCount,
        totalAllSales: t.totalSales,
        totalCashSales: t.paidOnBills,
        totalCreditSale: t.creditSales,
        duesCollected: t.duesCollected,
        totalSoldItems: t.soldItems,
        totalFreeItems: t.freeItems
      };
    });

    // Compute lorry-wise summaries (sum of that lorry's trips)
    const lorrySummaries = lorries.map(l => {
      const lorryLoads = enrichedLoadings.filter(ld => ld.lorryId === l.id);
      const totalAllSales = roundMoney(lorryLoads.reduce((sum, ld) => sum + ld.totalAllSales, 0));
      const totalCashSales = roundMoney(lorryLoads.reduce((sum, ld) => sum + ld.totalCashSales, 0));
      const totalCreditSale = roundMoney(lorryLoads.reduce((sum, ld) => sum + ld.totalCreditSale, 0));
      const duesCollected = roundMoney(lorryLoads.reduce((sum, ld) => sum + ld.duesCollected, 0));
      const cashRatio = totalAllSales > 0 ? (totalCashSales / totalAllSales) * 100 : 0;
      const totalSoldItems = roundQty(lorryLoads.reduce((sum, ld) => sum + ld.totalSoldItems, 0));

      return {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || null,
        routeCode: l.route?.code || null,
        loadingsCount: lorryLoads.length,
        ordersCount: lorryLoads.reduce((sum, ld) => sum + ld.billsCount, 0),
        totalAllSales,
        totalCashSales,
        totalCreditSale,
        duesCollected,
        cashRatio,
        totalSoldItems
      };
    });

    // Compute fleet-wide totals
    const totalAllSales = lorrySummaries.reduce((sum, l) => sum + l.totalAllSales, 0);
    const totalCashSales = lorrySummaries.reduce((sum, l) => sum + l.totalCashSales, 0);
    const totalCreditSale = lorrySummaries.reduce((sum, l) => sum + l.totalCreditSale, 0);
    const totalDuesCollected = lorrySummaries.reduce((sum, l) => sum + l.duesCollected, 0);
    const totalLoadedItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalLoadedItems, 0);
    const totalSoldItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalSoldItems, 0);
    const totalFreeItems = enrichedLoadings.reduce((sum, ld) => sum + (ld.totalFreeItems || 0), 0);
    const totalReturnedItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalReturnedItems, 0);

    const summary = {
      totalAllSales,
      totalCashSales,
      totalCreditSale,
      totalDuesCollected,
      totalLoadedItems,
      totalSoldItems,
      totalFreeItems,
      totalReturnedItems,
      activeLorriesCount: lorries.length,
      totalLoadingsCount: enrichedLoadings.length
    };

    res.json({
      summary,
      lorrySummaries,
      loadings: enrichedLoadings
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// SETTLEMENT LOG: each settled gate pass, by the day it was settled
// ========================================================
// What a settlement came to: the trip's money (what the driver should have handed over vs what he did)
// and its stock (taken out, sold, came back, stayed on the lorry, missing). Figures come from the
// trip's real bills, so a bill edited after the settlement shows here too.
async function settlementSummary(loadingId: string) {
  const ld = await prisma.lorryLoading.findUnique({
    where: { id: loadingId },
    include: { lorry: { include: { route: true } }, items: true, expenses: { select: { amount: true } } }
  });
  if (!ld || ld.status !== 'SETTLED') return null;
  const live = await computeLoadingTotals(prisma, ld.id);
  const next = await prisma.lorryLoading.findFirst({
    where: { lorryId: ld.lorryId, date: { gt: ld.date } }, orderBy: { date: 'asc' }, select: { date: true }
  });
  const window = next ? { gte: ld.date, lt: next.date } : { gte: ld.date };
  const repRows = await prisma.order.findMany({
    where: { lorryId: ld.lorryId, status: { not: 'CANCELLED' }, createdAt: window, repId: { not: null } },
    select: { repId: true }, distinct: ['repId']
  });
  const reps = repRows.length
    ? (await prisma.user.findMany({ where: { id: { in: repRows.map(r => r.repId as string) } }, select: { fullName: true } })).map(u => u.fullName)
    : [];

  let loaded = 0, carriedIn = 0, transferIn = 0, transferOut = 0, returned = 0, stayed = 0, short = 0, extra = 0;
  for (const it of ld.items) {
    const p = live?.perProduct.get(it.productId) || { sold: 0, free: 0 };
    const back = (it.returnedQty || 0) + (it.returnedFreeQty || 0);
    const stay = (it.carriedOutQty || 0) + (it.carriedOutFreeQty || 0);
    loaded += (it.loadedQty || 0) + (it.loadedFreeQty || 0);
    carriedIn += (it.carriedInQty || 0) + (it.carriedInFreeQty || 0);
    transferIn += (it.transferredInQty || 0) + (it.transferredInFreeQty || 0);
    transferOut += (it.transferredOutQty || 0) + (it.transferredOutFreeQty || 0);
    returned += back;
    stayed += stay;
    const diff = roundQty(lineNetLoaded(it) - p.sold - p.free - back - stay);
    if (diff > QTY_EPS) short += diff;
    else if (diff < -QTY_EPS) extra -= diff;
  }
  const expenses = roundMoney(ld.expenses.reduce((a, e) => a + (e.amount || 0), 0));
  const notes = ld.notes || '';
  const cashOnly = stayed > QTY_EPS || /\[Cash-only settlement/.test(notes);
  const expectedCash = roundMoney((live?.cashOnBills || 0) + (live?.cashDues || 0) - expenses);
  const handedOver = roundMoney(ld.cashCollected || 0);
  return {
    id: ld.id,
    loadingNumber: ld.loadingNumber,
    loadedAt: ld.date,
    settledAt: ld.settledAt,
    type: cashOnly ? 'CASH_ONLY' : 'FULL',
    carriedTo: (notes.match(/carried to (LOAD-[\w-]+)/) || [])[1] || null,
    lorry: { id: ld.lorryId, vehicleNumber: ld.lorry?.vehicleNumber || '', driverName: ld.lorry?.driverName || '', routeName: ld.lorry?.route?.name || '' },
    reps,
    money: {
      bills: live?.bills || 0,
      sales: live?.totalSalesAmount || 0,
      cashOnBills: live?.cashOnBills || 0,
      chequeOnBills: live?.chequeOnBills || 0,
      credit: live?.creditGiven || 0,
      cashDues: live?.cashDues || 0,
      expenses,
      expectedCash,
      handedOver,
      difference: roundMoney(handedOver - expectedCash)
    },
    stock: {
      loaded: roundQty(loaded),
      carriedIn: roundQty(carriedIn),
      transferIn: roundQty(transferIn),
      transferOut: roundQty(transferOut),
      sold: live?.totalSoldItems || 0,
      free: live?.totalFreeItems || 0,
      returned: roundQty(returned),
      stayedOnLorry: roundQty(stayed),
      short: roundQty(short),
      extra: roundQty(extra)
    },
    // The office's own notes, without the lines the system adds
    notes: notes.split('\n').filter(l => l.trim() && !/^\[(Top-up|Cash-only|Merged)/.test(l.trim()) && !/^Morning dispatch for route/.test(l.trim()) && !/^Carried over from/.test(l.trim())).join('\n')
  };
}

app.get('/api/reports/settlements', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId } = req.query;
    const where: any = { status: 'SETTLED' };
    if (from || to) where.settledAt = { ...(from ? { gte: new Date(String(from)) } : {}), ...(to ? { lte: new Date(String(to)) } : {}) };
    if (lorryId) where.lorryId = String(lorryId);
    const ids = await prisma.lorryLoading.findMany({ where, select: { id: true }, orderBy: { settledAt: 'desc' }, take: 500 });
    const settlements: any[] = [];
    for (let i = 0; i < ids.length; i += 10) {
      const chunk = await Promise.all(ids.slice(i, i + 10).map(x => settlementSummary(x.id)));
      settlements.push(...chunk.filter(Boolean));
    }
    res.json({ settlements });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// One loading sheet in full: items, the bills / returns / collections made on that trip, expenses.
// The trip runs from the loading's date until the same lorry's next loading (or now).
app.get('/api/reports/loadings/:id', async (req: Request, res: Response) => {
  try {
    const loading = await prisma.lorryLoading.findUnique({
      where: { id: req.params.id },
      include: {
        lorry: { include: { route: true } },
        items: { include: { product: { select: { name: true, sku: true, unit: true, unitPrice: true } } } },
        expenses: { orderBy: { date: 'asc' } }
      }
    });
    if (!loading) return res.status(404).json({ error: 'Loading not found.' });

    const next = await prisma.lorryLoading.findFirst({
      where: { lorryId: loading.lorryId, date: { gt: loading.date } },
      orderBy: { date: 'asc' },
      select: { date: true }
    });
    const window = { gte: loading.date, ...(next ? { lt: next.date } : {}) };

    const [orders, returns, collections, reps] = await Promise.all([
      prisma.order.findMany({
        where: { lorryId: loading.lorryId, status: { not: 'CANCELLED' }, createdAt: window },
        select: {
          id: true, orderNumber: true, paperBillNumber: true, createdAt: true, repId: true,
          netTotal: true, cashReceived: true, paidAmount: true, balanceAmount: true, returnAmount: true,
          discountAmount: true, paymentMethod: true, paymentStatus: true,
          allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } },
          customer: { select: { name: true, code: true } },
          _count: { select: { items: true } }
        },
        orderBy: { createdAt: 'asc' }
      }),
      prisma.orderReturn.findMany({
        where: { order: { lorryId: loading.lorryId, status: { not: 'CANCELLED' }, createdAt: window } },
        include: {
          product: { select: { name: true, sku: true, unit: true } },
          order: { select: { orderNumber: true, paperBillNumber: true, customer: { select: { name: true } } } }
        },
        orderBy: { createdAt: 'asc' }
      }),
      prisma.customerPayment.findMany({
        where: { lorryId: loading.lorryId, createdAt: window, OR: [{ chequeStatus: null }, { chequeStatus: { not: 'BOUNCED' } }] },
        include: { customer: { select: { name: true, code: true } }, allocations: { select: { orderId: true } } },
        orderBy: { createdAt: 'asc' }
      }),
      prisma.user.findMany({ where: { role: 'REP' }, select: { id: true, fullName: true } })
    ]);
    const repName = new Map(reps.map(r => [r.id, r.fullName]));
    // Units sold come from this trip's real (not cancelled) bills
    const live = await computeLoadingTotals(prisma, loading.id);

    const items = loading.items
      .map(it => {
        const p = live?.perProduct.get(it.productId) || { sold: 0, free: 0 };
        const soldQty = roundQty(p.sold), freeQty = roundQty(p.free);
        const loaded = it.loadedQty + (it.transferredInQty || 0) - (it.transferredOutQty || 0);
        const loadedFree = (it.loadedFreeQty || 0) + (it.transferredInFreeQty || 0) - (it.transferredOutFreeQty || 0);
        const carriedIn = (it.carriedInQty || 0) + (it.carriedInFreeQty || 0);
        const carriedOut = (it.carriedOutQty || 0) + (it.carriedOutFreeQty || 0);
        const onLorry = loaded + loadedFree + carriedIn - soldQty - freeQty - (it.returnedQty || 0) - (it.returnedFreeQty || 0);
        return {
          productName: it.product?.name || 'Item',
          sku: it.product?.sku || '',
          unit: it.product?.unit || '',
          unitPrice: it.product?.unitPrice || 0,
          loadedQty: it.loadedQty,
          loadedFreeQty: it.loadedFreeQty || 0,
          transferInQty: (it.transferredInQty || 0) + (it.transferredInFreeQty || 0),
          transferOutQty: (it.transferredOutQty || 0) + (it.transferredOutFreeQty || 0),
          carriedInQty: roundQty(carriedIn),
          carriedOutQty: roundQty(carriedOut),
          soldQty,
          freeQty,
          returnedQty: (it.returnedQty || 0) + (it.returnedFreeQty || 0),
          discrepancyQty: loading.status === 'SETTLED' ? roundQty(onLorry - carriedOut) : (it.discrepancyQty || 0),
          onLorry: loading.status === 'SETTLED' ? roundQty(carriedOut) : Math.max(0, onLorry),
          loadedValue: loaded * (it.product?.unitPrice || 0)
        };
      })
      .sort((a, b) => a.productName.localeCompare(b.productName));

    // Cheques taken on a bill of this trip are part of that bill, not a collection of old dues
    const chequeBillIds = new Set(orders.filter(o => o.paymentMethod === 'CHEQUE').map(o => o.id));
    const duesCollections = collections.filter(c => !(c.paymentMethod === 'CHEQUE' && c.allocations.length > 0 && c.allocations.every(a => chequeBillIds.has(a.orderId))));

    const bills = orders.map(o => {
      const split = splitBillAtBilling(o);
      const cash = split.paid;
      const balance = o.balanceAmount > 0 ? o.balanceAmount : Math.max(0, (o.netTotal || 0) - Math.max(o.paidAmount || 0, o.cashReceived || 0));
      return {
        id: o.id,
        billNumber: o.paperBillNumber || o.orderNumber,
        createdAt: o.createdAt,
        customerName: o.customer?.name || 'Walk-in',
        customerCode: o.customer?.code || '',
        repName: o.repId ? repName.get(o.repId) || '' : '',
        itemsCount: o._count.items,
        discount: o.discountAmount || 0,
        returnAmount: o.returnAmount || 0,
        netTotal: o.netTotal || 0,
        cash,
        credit: split.credit,
        balance,
        paymentStatus: o.paymentStatus
      };
    });

    const totals = {
      bills: bills.length,
      totalSales: roundMoney(bills.reduce((s, b) => s + b.netTotal, 0)),
      cashSales: roundMoney(bills.reduce((s, b) => s + b.cash, 0)),
      creditSales: roundMoney(bills.reduce((s, b) => s + b.credit, 0)),
      returnsValue: returns.reduce((s, r) => s + (r.total || 0), 0),
      collections: roundMoney(duesCollections.reduce((s, c) => s + (c.amount || 0), 0)),
      expenses: loading.expenses.reduce((s, e) => s + (e.amount || 0), 0),
      loadedValue: items.reduce((s, i) => s + i.loadedValue, 0)
    };

    res.json({
      id: loading.id,
      loadingNumber: loading.loadingNumber,
      date: loading.date,
      settledAt: loading.settledAt,
      status: loading.status,
      notes: loading.notes,
      lorry: {
        vehicleNumber: loading.lorry?.vehicleNumber || '',
        driverName: loading.lorry?.driverName || '',
        routeName: loading.lorry?.route?.name || '',
        routeCode: loading.lorry?.route?.code || ''
      },
      tripEnd: next?.date || null,
      settlement: loading.status === 'SETTLED' ? await settlementSummary(loading.id) : null,
      quantities: {
        loaded: loading.totalLoadedItems,
        sold: live ? live.totalSoldItems : loading.totalSoldItems,
        free: live ? live.totalFreeItems : loading.totalFreeItems,
        returned: loading.totalReturnedItems
      },
      totals,
      items,
      bills,
      returns: returns.map(r => ({
        id: r.id,
        createdAt: r.createdAt,
        productName: r.product?.name || 'Item',
        sku: r.product?.sku || '',
        unit: r.product?.unit || '',
        quantity: r.quantity,
        unitPrice: r.unitPrice,
        total: r.total,
        returnType: r.returnType,
        reason: r.reason || '',
        billNumber: r.order?.paperBillNumber || r.order?.orderNumber || '',
        customerName: r.order?.customer?.name || ''
      })),
      collections: duesCollections.map(c => ({
        id: c.id,
        receiptNumber: c.receiptNumber,
        createdAt: c.createdAt,
        customerName: c.customer?.name || '',
        customerCode: c.customer?.code || '',
        amount: c.amount,
        paymentMethod: c.paymentMethod,
        chequeNumber: c.chequeNumber || ''
      })),
      expenses: loading.expenses.map(e => ({
        id: e.id,
        date: e.date,
        category: e.category,
        title: e.title,
        amount: e.amount,
        paidTo: e.paidTo || ''
      }))
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Every payment received in a period, in one list:
//  - COLLECTION: customer payments / receipts (cash, cheque, bank) incl. cheques taken on a bill
//  - BILL: money taken on the bill itself when it was made. Later collections also raise a
//    bill's paid amount, so bill-time money = paid on the bill minus what collections allocated.
app.get('/api/reports/payments-received', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const range: any = {};
    if (from) range.gte = new Date(String(from));
    if (to) range.lte = new Date(String(to));
    const createdAt = from || to ? range : undefined;

    const [payments, bills, reps] = await Promise.all([
      prisma.customerPayment.findMany({
        where: createdAt ? { createdAt } : {},
        include: {
          customer: { select: { name: true, code: true, route: { select: { name: true, code: true } } } },
          lorry: { select: { vehicleNumber: true } },
          allocations: { include: { order: { select: { orderNumber: true, paperBillNumber: true } } } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.order.findMany({
        where: {
          status: { not: 'CANCELLED' },
          ...(createdAt ? { createdAt } : {}),
          OR: [{ cashReceived: { gt: 0 } }, { paidAmount: { gt: 0 } }]
        },
        select: {
          id: true, orderNumber: true, paperBillNumber: true, createdAt: true, repId: true,
          netTotal: true, cashReceived: true, paidAmount: true, paymentMethod: true,
          customer: { select: { name: true, code: true, route: { select: { name: true, code: true } } } },
          route: { select: { name: true, code: true } },
          lorry: { select: { vehicleNumber: true, driverName: true } },
          allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.user.findMany({ select: { id: true, fullName: true } })
    ]);
    const repName = new Map(reps.map(r => [r.id, r.fullName]));

    const entries: any[] = payments.map(p => ({
      id: p.id,
      kind: 'COLLECTION',
      date: p.createdAt,
      reference: p.receiptNumber,
      customerName: p.customer?.name || '',
      customerCode: p.customer?.code || '',
      routeName: p.customer?.route?.name || '',
      method: p.paymentMethod || 'CASH',
      chequeNumber: p.chequeNumber || '',
      bankName: p.bankName || '',
      chequeStatus: p.paymentMethod === 'CHEQUE' ? p.chequeStatus || 'PENDING' : '',
      collectedBy: p.collectedBy || '',
      vehicleNumber: p.lorry?.vehicleNumber || '',
      appliedTo: p.allocations.map(a => a.order?.paperBillNumber || a.order?.orderNumber).filter(Boolean),
      notes: p.notes || '',
      amount: p.amount || 0
    }));

    for (const o of bills) {
      // A cheque bill's cheque is listed as its own receipt, so the bill adds nothing here
      const atBilling = o.paymentMethod === 'CHEQUE' ? 0 : billTimePaid(o);
      if (atBilling <= 0.009) continue;
      const method = o.paymentMethod === 'CREDIT' || !o.paymentMethod ? 'CASH' : o.paymentMethod;
      entries.push({
        id: o.id,
        kind: 'BILL',
        date: o.createdAt,
        reference: o.paperBillNumber || o.orderNumber,
        customerName: o.customer?.name || 'Walk-in',
        customerCode: o.customer?.code || '',
        routeName: o.customer?.route?.name || o.route?.name || '',
        method,
        chequeNumber: '',
        bankName: '',
        chequeStatus: '',
        collectedBy: (o.repId && repName.get(o.repId)) || o.lorry?.driverName || 'Counter',
        vehicleNumber: o.lorry?.vehicleNumber || '',
        appliedTo: [o.paperBillNumber || o.orderNumber],
        notes: '',
        amount: atBilling
      });
    }
    entries.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

    res.json({ entries });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Vehicle-wise Returns & Damages Report (Minimal, Clean & Clear)
app.get('/api/reports/vehicle-returns', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId } = req.query;
    const dateFilter: any = {};
    if (from || to) {
      if (from) dateFilter.gte = new Date(from as string);
      if (to) dateFilter.lte = new Date(to as string);
    }

    // Returns are filtered by the day they were taken back (not the bill date) and charged to the lorry
    // that sold the goods (attribution), the same rule the rep and dashboard figures use. The lorry
    // that physically collected the return is kept as collectedVehicleNumber.
    const [lorries, allReturnRecords, loadings] = await Promise.all([
      prisma.lorry.findMany({
        include: { route: true },
        orderBy: { vehicleNumber: 'asc' }
      }),
      prisma.orderReturn.findMany({
        where: {
          ...(from || to ? { createdAt: dateFilter } : {}),
          order: { status: { not: 'CANCELLED' } }
        },
        include: {
          product: true,
          order: {
            include: {
              customer: true,
              lorry: { include: { route: true } },
              route: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.lorryLoading.findMany({
        where: (from || to) ? { date: dateFilter } : undefined,
        select: {
          id: true,
          lorryId: true,
          totalReturnedItems: true
        }
      })
    ]);

    const lorryById = new Map(lorries.map(l => [l.id, l]));
    // Rows written before attribution existed have no source and no attributed lorry/rep: fall back to
    // the collecting lorry. Otherwise attributedLorryId is the seller (null = warehouse counter sale).
    const sellerLorryOf = (r: any): string | null =>
      r.attributedLorryId || ((r.sourceOrderId || r.attributedRepId) ? null : (r.order.lorryId || null));
    const wantLorry = lorryId && typeof lorryId === 'string' && lorryId !== 'ALL' ? lorryId : null;
    const returnRecords = allReturnRecords.filter(r => {
      if (!wantLorry) return true;
      const seller = sellerLorryOf(r);
      return wantLorry === 'COUNTER' ? seller === null : seller === wantLorry;
    });

    // Map return records into flat details
    const returnDetails = returnRecords.map(r => {
      const sellerId = sellerLorryOf(r);
      const seller = sellerId ? lorryById.get(sellerId) : undefined;
      return {
      id: r.id,
      orderId: r.orderId,
      orderNumber: r.order.orderNumber,
      paperBillNumber: r.order.paperBillNumber,
      date: r.createdAt.toISOString(),
      customerId: r.order.customerId,
      customerName: r.order.customer?.name || 'Customer',
      customerCode: r.order.customer?.code || '',
      lorryId: sellerId,
      vehicleNumber: seller?.vehicleNumber || (sellerId ? 'Unknown Lorry' : 'Warehouse Counter'),
      driverName: seller?.driverName || (sellerId ? 'Driver' : 'Counter Sale'),
      routeName: r.order.route?.name || seller?.route?.name || (sellerId ? 'Route' : 'Direct Counter'),
      routeCode: r.order.route?.code || seller?.route?.code || '',
      collectedVehicleNumber: r.order.lorry?.vehicleNumber || 'Warehouse Counter',
      productId: r.productId,
      productName: r.product?.name || 'Product',
      sku: r.product?.sku || '',
      unit: r.product?.unit || 'Unit',
      quantity: r.quantity,
      unitPrice: r.unitPrice,
      total: r.total,
      returnType: (r.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE') as 'DAMAGE' | 'RESALE',
      reason: r.reason
      };
    });

    // Build vehicle-wise summaries
    const vehicleSummaries: any[] = lorries.map(l => {
      const vItems = returnDetails.filter(item => item.lorryId === l.id);
      const vOrders = new Set(vItems.map(i => i.orderId));

      const damageItems = vItems.filter(i => i.returnType === 'DAMAGE');
      const resaleItems = vItems.filter(i => i.returnType === 'RESALE');

      const damageCount = damageItems.reduce((acc, i) => acc + i.quantity, 0);
      const damageValue = damageItems.reduce((acc, i) => acc + i.total, 0);
      const resaleCount = resaleItems.reduce((acc, i) => acc + i.quantity, 0);
      const resaleValue = resaleItems.reduce((acc, i) => acc + i.total, 0);

      const eveningUnsoldReturnsCount = loadings
        .filter(ld => ld.lorryId === l.id)
        .reduce((acc, ld) => acc + (ld.totalReturnedItems || 0), 0);

      return {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || null,
        routeCode: l.route?.code || null,
        damageCount,
        damageValue,
        resaleCount,
        resaleValue,
        totalReturnsCount: damageCount + resaleCount,
        totalReturnsValue: damageValue + resaleValue,
        eveningUnsoldReturnsCount,
        billsWithReturnsCount: vOrders.size,
        items: vItems
      };
    });

    // Also include Counter returns if any or if specifically requested
    const counterItems = returnDetails.filter(item => !item.lorryId);
    if (counterItems.length > 0 || lorryId === 'COUNTER') {
      const counterOrders = new Set(counterItems.map(i => i.orderId));
      const damageItems = counterItems.filter(i => i.returnType === 'DAMAGE');
      const resaleItems = counterItems.filter(i => i.returnType === 'RESALE');

      const damageCount = damageItems.reduce((acc, i) => acc + i.quantity, 0);
      const damageValue = damageItems.reduce((acc, i) => acc + i.total, 0);
      const resaleCount = resaleItems.reduce((acc, i) => acc + i.quantity, 0);
      const resaleValue = resaleItems.reduce((acc, i) => acc + i.total, 0);

      vehicleSummaries.push({
        lorryId: null,
        vehicleNumber: 'Warehouse Counter',
        driverName: 'Direct Walk-in / Office',
        routeName: 'Central Warehouse',
        routeCode: 'WH-01',
        damageCount,
        damageValue,
        resaleCount,
        resaleValue,
        totalReturnsCount: damageCount + resaleCount,
        totalReturnsValue: damageValue + resaleValue,
        eveningUnsoldReturnsCount: 0,
        billsWithReturnsCount: counterOrders.size,
        items: counterItems
      });
    }

    // Filter if specific vehicle requested
    const filteredVehicles = (lorryId && lorryId !== 'ALL')
      ? vehicleSummaries.filter(v => (lorryId === 'COUNTER' ? v.lorryId === null : v.lorryId === lorryId))
      : vehicleSummaries;

    // Overall fleet totals
    const totalReturnValue = returnDetails.reduce((sum, i) => sum + i.total, 0);
    const totalDamageValue = returnDetails.filter(i => i.returnType === 'DAMAGE').reduce((sum, i) => sum + i.total, 0);
    const totalDamageUnits = returnDetails.filter(i => i.returnType === 'DAMAGE').reduce((sum, i) => sum + i.quantity, 0);
    const totalResaleValue = returnDetails.filter(i => i.returnType === 'RESALE').reduce((sum, i) => sum + i.total, 0);
    const totalResaleUnits = returnDetails.filter(i => i.returnType === 'RESALE').reduce((sum, i) => sum + i.quantity, 0);
    const totalEveningUnsoldUnits = loadings.reduce((sum, ld) => sum + (ld.totalReturnedItems || 0), 0);
    const totalVehiclesWithReturns = vehicleSummaries.filter(v => v.totalReturnsCount > 0).length;
    const totalBillsWithReturns = new Set(returnDetails.map(i => i.orderId)).size;

    res.json({
      summary: {
        totalReturnValue,
        totalDamageValue,
        totalDamageUnits,
        totalResaleValue,
        totalResaleUnits,
        totalEveningUnsoldUnits,
        totalVehiclesWithReturns,
        totalBillsWithReturns
      },
      vehicles: filteredVehicles,
      recentReturnItems: returnDetails
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Sales Rep Performance, Targets & Route Distribution Report with date filtering
app.get('/api/reports/rep-performance', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      orderWhere.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const startOfMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const periodDayCount = rangeDays(from, to);

    const [reps, ordersInPeriod, mtdOrders, customersInPeriod, periodReturns, mtdReturns] = await Promise.all([
      prisma.user.findMany({
        where: { role: 'REP' },
        include: {
          lorry: { include: { route: true } }
        },
        orderBy: { fullName: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        include: {
          customer: true,
          lorry: { include: { route: true } },
          allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.order.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          status: { not: 'CANCELLED' }
        },
        select: {
          id: true,
          lorryId: true,
          repId: true,
          subtotal: true,
          discountAmount: true,
          netTotal: true
        }
      }),
      prisma.customer.findMany({
        where: from || to ? {
          createdAt: {
            gte: from ? new Date(from as string) : undefined,
            lte: to ? new Date(to as string) : undefined
          }
        } : {},
        select: {
          id: true,
          routeId: true
        }
      }),
      prisma.orderReturn.findMany({
        where: {
          ...(from || to ? { createdAt: orderWhere.createdAt } : {}),
          order: { status: { not: 'CANCELLED' } }
        },
        select: {
          total: true,
          attributedLorryId: true,
          attributedRepId: true,
          order: { select: { lorryId: true } }
        }
      }),
      prisma.orderReturn.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          order: { status: { not: 'CANCELLED' } }
        },
        select: {
          total: true,
          attributedLorryId: true,
          attributedRepId: true,
          order: { select: { lorryId: true } }
        }
      })
    ]);

    // Build Rep Summaries
    const repSummaries = reps.map(r => {
      const repOrders = ordersInPeriod.filter(o => orderBelongsToRep(o, r));
      const periodGrossSales = repOrders.reduce((sum, o) => sum + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
      const periodReturnsDeducted = periodReturns
        .filter((ret: any) => returnBelongsToRep(ret, r))
        .reduce((sum: number, ret: any) => sum + (ret.total || 0), 0);
      const periodSales = Math.max(0, periodGrossSales - periodReturnsDeducted);
      // Paid on the bill (cash or cheque) vs left on credit, as at billing; later collections don't move it
      const periodCash = roundMoney(repOrders.reduce((sum, o) => sum + billTimePaid(o), 0));
      const periodCredit = roundMoney(repOrders.reduce((sum, o) => sum + billTimeCredit(o), 0));
      const cashRatio = periodSales > 0 ? (periodCash / periodSales) * 100 : 0;
      const ordersCount = repOrders.length;

      const dailyTarget = r.dailyTarget || 20000;
      const monthlyTarget = r.monthlyTarget || 500000;
      const targetNewClients = r.targetNewClients || 5;

      const periodTarget = dailyTarget * periodDayCount;
      const dailyAchievementPercentage = periodTarget > 0 ? Math.round((periodSales / periodTarget) * 100) : 0;

      const repMtdOrders = mtdOrders.filter(o => orderBelongsToRep(o, r));
      const grossMtdSales = repMtdOrders.reduce((sum, o) => sum + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
      const mtdReturnsDeducted = mtdReturns
        .filter((ret: any) => returnBelongsToRep(ret, r))
        .reduce((sum: number, ret: any) => sum + (ret.total || 0), 0);
      const monthToDateSales = Math.max(0, grossMtdSales - mtdReturnsDeducted);
      const monthlyAchievementPercentage = monthlyTarget > 0 ? Math.round((monthToDateSales / monthlyTarget) * 100) : 0;

      const newClientsCount = customersInPeriod.filter(c => c.routeId && c.routeId === r.lorry?.routeId).length;

      const statusBadge: 'MET_TARGET' | 'ON_TRACK' | 'IN_PROGRESS' =
        dailyAchievementPercentage >= 100
          ? 'MET_TARGET'
          : dailyAchievementPercentage >= 70
            ? 'ON_TRACK'
            : 'IN_PROGRESS';

      return {
        repId: r.id,
        fullName: r.fullName,
        username: r.username,
        phone: r.phone,
        status: r.status as 'ACTIVE' | 'INACTIVE',
        lorryId: r.lorryId,
        vehicleNumber: r.lorry?.vehicleNumber || null,
        driverName: r.lorry?.driverName || null,
        routeName: r.lorry?.route?.name || null,
        routeCode: r.lorry?.route?.code || null,
        dailyTarget,
        periodTarget,
        periodDays: periodDayCount,
        monthlyTarget,
        targetNewClients,
        periodSales,
        periodGrossSales,
        periodReturnsDeducted,
        periodCash,
        periodCredit,
        cashRatio,
        ordersCount,
        dailyAchievementPercentage,
        monthToDateSales,
        monthlyAchievementPercentage,
        newClientsCount,
        statusBadge
      };
    });

    // Build Rep Orders Detailed Log
    const repOrders = ordersInPeriod.map(o => {
      const rep = reps.find(r => orderBelongsToRep(o, r));
      return {
        orderId: o.id,
        orderNumber: o.orderNumber,
        paperBillNumber: o.paperBillNumber,
        customerId: o.customerId,
        customerName: o.customer?.name || 'Walk-in',
        customerCode: o.customer?.code || '',
        repId: rep?.id || null,
        repName: rep?.fullName || o.lorry?.driverName || 'Driver Rep',
        lorryId: o.lorryId,
        vehicleNumber: o.lorry?.vehicleNumber || null,
        routeName: o.lorry?.route?.name || (o as any).route?.name || null,
        netTotal: o.netTotal,
        cashReceived: o.cashReceived,
        paidAmount: o.paidAmount,
        balanceAmount: o.balanceAmount,
        // As at billing (matches the rep summary's paid / credit split)
        paidAtBilling: billTimePaid(o),
        creditAtBilling: billTimeCredit(o),
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
        chequeNumber: (o as any).chequeNumber || null,
        bankName: (o as any).bankName || null,
        createdAt: o.createdAt.toISOString()
      };
    });

    // Compute Summary totals across all reps
    const totalRepSales = repSummaries.reduce((sum, r) => sum + r.periodSales, 0);
    const totalRepCash = repSummaries.reduce((sum, r) => sum + r.periodCash, 0);
    const totalRepCredit = repSummaries.reduce((sum, r) => sum + r.periodCredit, 0);
    const totalRepBills = repSummaries.reduce((sum, r) => sum + r.ordersCount, 0);
    const totalDailyTarget = repSummaries.reduce((sum, r) => sum + r.periodTarget, 0);
    const totalMonthlyTarget = repSummaries.reduce((sum, r) => sum + r.monthlyTarget, 0);
    const avgDailyAchievement =
      totalDailyTarget > 0 ? Math.round((totalRepSales / totalDailyTarget) * 100) : 0;
    const totalMtdSales = repSummaries.reduce((sum, r) => sum + r.monthToDateSales, 0);
    const avgMonthlyAchievement =
      totalMonthlyTarget > 0 ? Math.round((totalMtdSales / totalMonthlyTarget) * 100) : 0;

    const summary = {
      totalRepSales,
      totalRepCash,
      totalRepCredit,
      totalRepBills,
      totalDailyTarget,
      totalMonthlyTarget,
      avgDailyAchievement,
      avgMonthlyAchievement,
      activeRepsCount: repSummaries.filter(r => r.status === 'ACTIVE').length
    };

    res.json({
      summary,
      repSummaries,
      repOrders
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Sales summary by route with date filtering
// One rep's credit bills (item by item) and the return items deducted from that rep
app.get('/api/reports/rep-detail', async (req: Request, res: Response) => {
  try {
    const { repId, from, to } = req.query;
    if (!repId || typeof repId !== 'string') {
      return res.status(400).json({ error: 'repId is required.' });
    }
    const rep = await prisma.user.findUnique({
      where: { id: repId },
      select: { id: true, fullName: true, lorryId: true }
    });
    if (!rep) return res.status(404).json({ error: 'Rep not found.' });

    const createdAt = from || to
      ? { gte: from ? new Date(from as string) : undefined, lte: to ? new Date(to as string) : undefined }
      : undefined;

    // Same attribution rules as the rep reports (older records fall back to the rep's lorry)
    const repOrderScope: any = {
      OR: [{ repId: rep.id }, ...(rep.lorryId ? [{ repId: null, lorryId: rep.lorryId }] : [])]
    };
    const repReturnScope: any = {
      OR: [
        { attributedRepId: rep.id },
        ...(rep.lorryId
          ? [
              { attributedRepId: null, attributedLorryId: rep.lorryId },
              { attributedRepId: null, attributedLorryId: null, order: { lorryId: rep.lorryId } }
            ]
          : [])
      ]
    };

    const [creditOrders, returns] = await Promise.all([
      prisma.order.findMany({
        where: {
          AND: [repOrderScope],
          status: { not: 'CANCELLED' },
          paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
          ...(createdAt ? { createdAt } : {})
        },
        include: {
          customer: { select: { name: true, code: true, phone: true } },
          items: { include: { product: { select: { name: true, sku: true, unit: true } } } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.orderReturn.findMany({
        where: {
          AND: [repReturnScope, { order: { status: { not: 'CANCELLED' } } }],
          ...(createdAt ? { createdAt } : {})
        },
        include: {
          product: { select: { name: true, sku: true, unit: true } },
          order: {
            select: {
              orderNumber: true,
              paperBillNumber: true,
              repId: true,
              customer: { select: { name: true, code: true } }
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      })
    ]);

    const sourceIds = Array.from(new Set(returns.map(r => r.sourceOrderId).filter((x): x is string => !!x)));
    const collectorIds = Array.from(new Set(returns.map(r => r.order.repId).filter((x): x is string => !!x)));
    const [sourceOrders, collectors] = await Promise.all([
      sourceIds.length
        ? prisma.order.findMany({ where: { id: { in: sourceIds } }, select: { id: true, orderNumber: true, paperBillNumber: true, createdAt: true } })
        : Promise.resolve([] as { id: string; orderNumber: string; paperBillNumber: string | null; createdAt: Date }[]),
      collectorIds.length
        ? prisma.user.findMany({ where: { id: { in: collectorIds } }, select: { id: true, fullName: true } })
        : Promise.resolve([] as { id: string; fullName: string }[])
    ]);
    const sourceMap = new Map(sourceOrders.map(o => [o.id, o]));
    const collectorMap = new Map(collectors.map(u => [u.id, u.fullName]));

    const creditBills = creditOrders
      .map(o => {
        const balance = o.balanceAmount > 0 ? o.balanceAmount : Math.max(0, o.netTotal - (o.paidAmount || 0));
        return {
          orderId: o.id,
          billNumber: o.paperBillNumber || o.orderNumber,
          createdAt: o.createdAt,
          customerName: o.customer?.name || 'Walk-in',
          customerCode: o.customer?.code || '',
          customerPhone: o.customer?.phone || '',
          paymentStatus: o.paymentStatus,
          netTotal: o.netTotal,
          paidAmount: o.paidAmount || 0,
          returnAmount: o.returnAmount || 0,
          balance,
          items: o.items.map(i => ({
            productName: i.product?.name || 'Item',
            sku: i.product?.sku || '',
            unit: i.product?.unit || '',
            quantity: i.quantity,
            freeQuantity: i.freeQuantity || 0,
            unitPrice: i.unitPrice,
            lineTotal: i.lineTotal
          }))
        };
      })
      .filter(b => b.balance > 0.009);

    const returnItems = returns.map(r => {
      const src = r.sourceOrderId ? sourceMap.get(r.sourceOrderId) : undefined;
      return {
        id: r.id,
        createdAt: r.createdAt,
        customerName: r.order.customer?.name || 'Walk-in',
        customerCode: r.order.customer?.code || '',
        productName: r.product?.name || 'Item',
        sku: r.product?.sku || '',
        unit: r.product?.unit || '',
        quantity: r.quantity,
        unitPrice: r.unitPrice,
        total: r.total,
        returnType: r.returnType,
        reason: r.reason || '',
        collectedBillNumber: r.order.paperBillNumber || r.order.orderNumber,
        collectedByName: (r.order.repId && collectorMap.get(r.order.repId)) || null,
        sourceBillNumber: src ? (src.paperBillNumber || src.orderNumber) : null,
        sourceBillDate: src?.createdAt || null
      };
    });

    res.json({
      rep: { id: rep.id, fullName: rep.fullName },
      creditBills,
      creditTotals: {
        bills: creditBills.length,
        billed: creditBills.reduce((a, b) => a + b.netTotal, 0),
        paid: creditBills.reduce((a, b) => a + b.paidAmount, 0),
        balance: creditBills.reduce((a, b) => a + b.balance, 0)
      },
      returnItems,
      returnTotals: {
        lines: returnItems.length,
        quantity: returnItems.reduce((a, r) => a + r.quantity, 0),
        value: returnItems.reduce((a, r) => a + r.total, 0)
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/reports/route-sales', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      orderWhere.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const [routes, allOrders] = await Promise.all([
      prisma.route.findMany({
        include: {
          lorries: true,
          customers: true
        },
        orderBy: { code: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        select: {
          id: true,
          routeId: true,
          lorryId: true,
          customerId: true,
          netTotal: true,
          cashReceived: true,
          returnAmount: true,
          paymentMethod: true,
          paymentStatus: true,
          paidAmount: true,
          allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } }
        }
      })
    ]);

    // A bill used to be counted on every route it touched (its own route, its lorry's route and its
    // customer's route), so one bill could appear on two routes. Pick one: the bill's route, else the
    // customer's route, else the lorry's route.
    const customerRoute = new Map<string, string>();
    const lorryRoute = new Map<string, string>();
    for (const r of routes) {
      r.customers.forEach(c => customerRoute.set(c.id, r.id));
      r.lorries.forEach(l => lorryRoute.set(l.id, r.id));
    }
    const routeOfOrder = new Map<string, string | undefined>(allOrders.map(o => [
      o.id,
      o.routeId || (o.customerId ? customerRoute.get(o.customerId) : undefined) || (o.lorryId ? lorryRoute.get(o.lorryId) : undefined)
    ]));

    const routeSummaries = routes.map(r => {

      // Each bill belongs to exactly one route (see routeOfOrder), so route totals add up to real sales
      const routeOrders = allOrders.filter(o => routeOfOrder.get(o.id) === r.id);

      const totalSales = roundMoney(routeOrders.reduce((acc, o) => acc + (o.netTotal || 0), 0));
      // Paid on the bill (cash or cheque) vs left on credit, as at billing
      const totalCash = roundMoney(routeOrders.reduce((acc, o) => acc + billTimePaid(o), 0));
      const totalCredit = roundMoney(routeOrders.reduce((acc, o) => acc + billTimeCredit(o), 0));
      const totalBills = routeOrders.length;
      const creditBillsCount = routeOrders.filter(o => billTimeCredit(o) > 0.009).length;
      const cashBillsCount = totalBills - creditBillsCount;

      // Returns / damages collected in the period (value deducted from bills)
      const totalReturns = routeOrders.reduce((acc, o) => acc + (o.returnAmount || 0), 0);
      const returnBillsCount = routeOrders.filter(o => (o.returnAmount || 0) > 0).length;

      // Current outstanding owed by this route's customers (not period-bound)
      const totalOutstanding = r.customers.reduce((acc, c) => acc + Math.max(0, c.outstandingBalance || 0), 0);
      const outstandingCustomersCount = r.customers.filter(c => (c.outstandingBalance || 0) > 0.009).length;

      return {
        totalReturns,
        returnBillsCount,
        totalOutstanding,
        outstandingCustomersCount,
        id: r.id,
        code: r.code,
        name: r.name,
        description: r.description,
        lorry: r.lorries[0] || null,
        customerCount: r.customers.length,
        totalBills,
        cashBillsCount,
        creditBillsCount,
        totalSales,
        totalCash,
        totalCredit
      };
    });

    res.json(routeSummaries);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Every customer who owes money, grouped by route, with ageing of their unpaid bills.
// Outstanding is the customer's current balance (not period-bound). It is spread over
// their unpaid bills newest-first (older bills are assumed settled first); anything left
// over with no unpaid bill behind it is reported as "Opening / other".
app.get('/api/reports/route-customer-outstanding', async (_req: Request, res: Response) => {
  try {
    const [routes, customers] = await Promise.all([
      prisma.route.findMany({
        select: { id: true, code: true, name: true, _count: { select: { customers: true } } },
        orderBy: { code: 'asc' }
      }),
      prisma.customer.findMany({
        where: { outstandingBalance: { gt: 0.009 } },
        select: {
          id: true, code: true, name: true, companyName: true, phone: true, deliveryAddress: true,
          routeId: true, creditLimit: true, outstandingBalance: true
        }
      })
    ]);
    const customerIds = customers.map(c => c.id);

    const [unpaidOrders, lastPayments, lastBills, unroutedCount] = await Promise.all([
      customerIds.length
        ? prisma.order.findMany({
            where: {
              customerId: { in: customerIds },
              status: { not: 'CANCELLED' },
              paymentStatus: { in: ['UNPAID', 'PARTIAL'] }
            },
            select: { id: true, customerId: true, createdAt: true, netTotal: true, paidAmount: true, balanceAmount: true },
            orderBy: { createdAt: 'desc' }
          })
        : Promise.resolve([] as any[]),
      customerIds.length
        ? prisma.customerPayment.findMany({
            where: { customerId: { in: customerIds } },
            select: { customerId: true, amount: true, createdAt: true },
            orderBy: { createdAt: 'desc' }
          })
        : Promise.resolve([] as any[]),
      customerIds.length
        ? prisma.order.groupBy({
            by: ['customerId'],
            where: { customerId: { in: customerIds }, status: { not: 'CANCELLED' } },
            _max: { createdAt: true }
          })
        : Promise.resolve([] as any[]),
      prisma.customer.count({ where: { routeId: null } })
    ]);

    const ordersByCustomer = new Map<string, any[]>();
    for (const o of unpaidOrders) {
      if (!o.customerId) continue;
      const list = ordersByCustomer.get(o.customerId) || [];
      list.push(o);
      ordersByCustomer.set(o.customerId, list);
    }
    const lastPaymentByCustomer = new Map<string, { amount: number; createdAt: Date }>();
    for (const p of lastPayments) {
      if (!lastPaymentByCustomer.has(p.customerId)) lastPaymentByCustomer.set(p.customerId, p);
    }
    const lastBillByCustomer = new Map<string, Date | null>(
      (lastBills as any[]).map(b => [b.customerId, b._max?.createdAt || null])
    );

    const now = Date.now();
    const DAY = 86400000;
    const emptyAging = () => ({ d0_30: 0, d31_60: 0, d61_90: 0, d90p: 0, opening: 0 });
    const bucketFor = (days: number) => (days <= 30 ? 'd0_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90p');

    const rows = customers.map(c => {
      const outstanding = Math.max(0, c.outstandingBalance || 0);
      const bills = ordersByCustomer.get(c.id) || []; // newest first
      const aging = emptyAging();
      let remaining = outstanding;
      let unpaidBills = 0;
      let oldestDate: Date | null = null;
      for (const b of bills) {
        if (remaining <= 0.009) break;
        const billBal = b.balanceAmount > 0 ? b.balanceAmount : Math.max(0, (b.netTotal || 0) - (b.paidAmount || 0));
        if (billBal <= 0.009) continue;
        const portion = Math.min(billBal, remaining);
        remaining -= portion;
        unpaidBills += 1;
        oldestDate = b.createdAt;
        const days = Math.floor((now - new Date(b.createdAt).getTime()) / DAY);
        (aging as any)[bucketFor(days)] += portion;
      }
      if (remaining > 0.009) aging.opening += remaining;
      const lp = lastPaymentByCustomer.get(c.id);
      return {
        id: c.id,
        code: c.code,
        name: c.name,
        companyName: c.companyName || '',
        phone: c.phone || '',
        address: c.deliveryAddress || '',
        routeId: c.routeId,
        creditLimit: c.creditLimit || 0,
        outstanding,
        overLimit: (c.creditLimit || 0) > 0 && outstanding > (c.creditLimit || 0),
        unpaidBills,
        oldestBillDate: oldestDate,
        daysOutstanding: oldestDate ? Math.floor((now - new Date(oldestDate).getTime()) / DAY) : null,
        lastPaymentDate: lp?.createdAt || null,
        lastPaymentAmount: lp?.amount || 0,
        lastBillDate: lastBillByCustomer.get(c.id) || null,
        aging
      };
    });

    const addAging = (a: any, b: any) => { for (const k of Object.keys(a)) a[k] += b[k] || 0; };
    const buildGroup = (id: string | null, code: string, name: string, customerCount: number) => {
      const list = rows
        .filter(r => (r.routeId || null) === id)
        .sort((a, b) => b.outstanding - a.outstanding);
      const aging = emptyAging();
      list.forEach(r => addAging(aging, r.aging));
      return {
        id, code, name, customerCount,
        customersOwing: list.length,
        totalOutstanding: list.reduce((s, r) => s + r.outstanding, 0),
        unpaidBills: list.reduce((s, r) => s + r.unpaidBills, 0),
        overLimitCount: list.filter(r => r.overLimit).length,
        aging,
        customers: list
      };
    };

    const groups = routes.map(r => buildGroup(r.id, r.code, r.name, r._count.customers));
    const knownRouteIds = new Set(routes.map(r => r.id));
    if (rows.some(r => !r.routeId || !knownRouteIds.has(r.routeId))) {
      rows.forEach(r => { if (r.routeId && !knownRouteIds.has(r.routeId)) r.routeId = null; });
      groups.push(buildGroup(null, '-', 'No Route', unroutedCount));
    }

    const totalAging = emptyAging();
    groups.forEach(g => addAging(totalAging, g.aging));
    res.json({
      generatedAt: new Date(),
      totals: {
        totalOutstanding: rows.reduce((s, r) => s + r.outstanding, 0),
        customersOwing: rows.length,
        unpaidBills: rows.reduce((s, r) => s + r.unpaidBills, 0),
        overLimitCount: rows.filter(r => r.overLimit).length,
        aging: totalAging
      },
      routes: groups
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// End-of-day sales summary
app.get('/api/reports/sales-summary', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId, routeId } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const where: any = {
      createdAt: {
        gte: startDate,
        lte: endDate
      }
    };

    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId;
    }
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } },
        allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } }
      },
      orderBy: { createdAt: 'desc' }
    });

    const validOrders = orders.filter(o => o.status !== 'CANCELLED');
    const totalGross = validOrders.reduce((acc, o) => acc + o.subtotal, 0);
    const totalDiscounts = validOrders.reduce((acc, o) => acc + o.discountAmount, 0);
    const totalNet = validOrders.reduce((acc, o) => acc + o.netTotal, 0);
    const totalCash = roundMoney(validOrders.reduce((acc, o) => acc + billTimeCash(o), 0));
    const totalCheque = roundMoney(validOrders.filter(o => o.paymentMethod === 'CHEQUE').reduce((acc, o) => acc + (o.netTotal || 0), 0));
    const totalCredit = roundMoney(validOrders.reduce((acc, o) => acc + billTimeCredit(o), 0));

    res.json({
      from: startDate.toISOString(),
      to: endDate.toISOString(),
      ordersCount: validOrders.length,
      totalGross,
      totalDiscounts,
      totalNet,
      totalCash,
      totalCheque,
      totalCredit,
      orders: orders.map(withBillingSplit)
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Billed free issues (item-wise) report
app.get('/api/reports/free-issues', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId, routeId } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const where: any = {
      createdAt: {
        gte: startDate,
        lte: endDate
      },
      status: { not: 'CANCELLED' }
    };

    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      if (lorryId === 'COUNTER') {
        where.lorryId = null;
      } else {
        where.lorryId = lorryId;
      }
    }
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: {
          include: {
            product: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const productMap = new Map<string, any>();
    let grandTotalFreeUnits = 0;
    let grandTotalStandardFreeUnits = 0;
    let grandTotalExtraFreeUnits = 0;
    let grandTotalPaidUnits = 0;
    let grandTotalFreeRetailValue = 0;
    let grandTotalExtraFreeRetailValue = 0;
    let grandTotalFreeCostValue = 0;
    let grandTotalExtraFreeCostValue = 0;
    const ordersWithFreeSet = new Set<string>();
    const ordersWithExtraFreeSet = new Set<string>();

    for (const order of orders) {
      let orderHasFree = false;
      let orderHasExtraFree = false;

      for (const item of order.items) {
        const prod = item.product;
        const paidQty = item.quantity || 0;
        const freeQty = item.freeQuantity || 0;
        const buyRatio = prod.freeRatioBuy || 0;
        const getRatio = prod.freeRatioGet || 0;

        // Standard ratio calculation (e.g. 48 -> 4, paid 96 => 8 standard free)
        const standardEligibleFree = (buyRatio > 0 && getRatio > 0)
          ? Math.floor(paidQty / buyRatio) * getRatio
          : 0;
        const standardGiven = Math.min(freeQty, standardEligibleFree);
        const extraFree = Math.max(0, freeQty - standardEligibleFree);

        const freeVal = freeQty * (item.unitPrice || prod.unitPrice || 0);
        const extraVal = extraFree * (item.unitPrice || prod.unitPrice || 0);
        const freeCost = freeQty * (prod.costPrice || 0);
        const extraCost = extraFree * (prod.costPrice || 0);

        grandTotalPaidUnits += paidQty;
        grandTotalFreeUnits += freeQty;
        grandTotalStandardFreeUnits += standardGiven;
        grandTotalExtraFreeUnits += extraFree;
        grandTotalFreeRetailValue += freeVal;
        grandTotalExtraFreeRetailValue += extraVal;
        grandTotalFreeCostValue += freeCost;
        grandTotalExtraFreeCostValue += extraCost;

        if (freeQty > 0) {
          orderHasFree = true;
        }
        if (extraFree > 0) {
          orderHasExtraFree = true;
        }

        let stat = productMap.get(prod.id);
        if (!stat) {
          stat = {
            productId: prod.id,
            productName: prod.name,
            sku: prod.sku,
            category: prod.category || 'General',
            unit: prod.unit || 'pcs',
            unitPrice: item.unitPrice || prod.unitPrice || 0,
            costPrice: prod.costPrice || 0,
            freeRatioBuy: buyRatio,
            freeRatioGet: getRatio,
            paidQuantity: 0,
            freeQuantity: 0,
            standardFreeQuantity: 0,
            extraFreeQuantity: 0,
            totalQuantity: 0,
            freeRatioPercent: 0,
            freeRetailValue: 0,
            extraFreeRetailValue: 0,
            freeCostValue: 0,
            extraFreeCostValue: 0,
            paidRevenue: 0,
            billsCount: 0,
            extraBillsCount: 0,
            bills: []
          };
          productMap.set(prod.id, stat);
        }

        stat.paidQuantity += paidQty;
        stat.freeQuantity += freeQty;
        stat.standardFreeQuantity += standardGiven;
        stat.extraFreeQuantity += extraFree;
        stat.totalQuantity += (paidQty + freeQty);
        stat.paidRevenue += (item.lineTotal || (paidQty * stat.unitPrice));
        stat.freeRetailValue += freeVal;
        stat.extraFreeRetailValue += extraVal;
        stat.freeCostValue += freeCost;
        stat.extraFreeCostValue += extraCost;

        if (freeQty > 0) {
          stat.billsCount += 1;
          if (extraFree > 0) {
            stat.extraBillsCount += 1;
          }
          stat.bills.push({
            orderId: order.id,
            orderNumber: order.orderNumber,
            paperBillNumber: order.paperBillNumber || null,
            date: order.createdAt.toISOString(),
            customerName: order.customer?.name || 'Walk-in Customer',
            customerCode: order.customer?.code || '',
            lorryNumber: order.lorry?.vehicleNumber || 'Warehouse Counter',
            paidQty,
            freeQty,
            standardFreeQty: standardGiven,
            extraFreeQty: extraFree,
            hasExtraFree: extraFree > 0,
            freeValue: freeVal,
            extraFreeValue: extraVal
          });
        }
      }

      if (orderHasFree) {
        ordersWithFreeSet.add(order.id);
      }
      if (orderHasExtraFree) {
        ordersWithExtraFreeSet.add(order.id);
      }
    }

    const items = Array.from(productMap.values()).map(item => {
      item.freeRatioPercent = item.totalQuantity > 0
        ? Math.round((item.freeQuantity / item.totalQuantity) * 1000) / 10
        : 0;
      return item;
    });

    // Primary sort: products with extraFreeQuantity > 0 first, then freeQuantity > 0, then paid quantity
    items.sort((a, b) => {
      if (b.extraFreeQuantity !== a.extraFreeQuantity) {
        return b.extraFreeQuantity - a.extraFreeQuantity;
      }
      if (b.freeQuantity !== a.freeQuantity) {
        return b.freeQuantity - a.freeQuantity;
      }
      return b.paidQuantity - a.paidQuantity;
    });

    const totalUnits = grandTotalPaidUnits + grandTotalFreeUnits;
    const overallFreePercent = totalUnits > 0
      ? Math.round((grandTotalFreeUnits / totalUnits) * 1000) / 10
      : 0;

    res.json({
      from: startDate.toISOString(),
      to: endDate.toISOString(),
      summary: {
        totalOrdersCount: orders.length,
        ordersWithFreeCount: ordersWithFreeSet.size,
        ordersWithExtraFreeCount: ordersWithExtraFreeSet.size,
        totalFreeUnits: grandTotalFreeUnits,
        totalStandardFreeUnits: grandTotalStandardFreeUnits,
        totalExtraFreeUnits: grandTotalExtraFreeUnits,
        totalPaidUnits: grandTotalPaidUnits,
        totalUnits,
        overallFreePercent,
        totalFreeRetailValue: grandTotalFreeRetailValue,
        totalExtraFreeRetailValue: grandTotalExtraFreeRetailValue,
        totalFreeCostValue: grandTotalFreeCostValue,
        totalExtraFreeCostValue: grandTotalExtraFreeCostValue,
        distinctPromotionalItemsCount: items.filter(i => i.freeQuantity > 0).length
      },
      items
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Stock movement history with date filtering
app.get('/api/reports/stock-movements', async (req: Request, res: Response) => {
  try {
    const { type, limit, from, to } = req.query;
    const where: any = {};
    if (type && typeof type === 'string' && type !== 'ALL') {
      where.type = type;
    }
    if (from || to) {
      where.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const movements = await prisma.stockMovement.findMany({
      where,
      include: { product: true },
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : 100
    });

    res.json(movements);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Customer outstanding balances
app.get('/api/reports/customer-balances', async (_req: Request, res: Response) => {
  try {
    const customers = await prisma.customer.findMany({
      where: { outstandingBalance: { gt: 0 } },
      include: { route: true },
      orderBy: { outstandingBalance: 'desc' }
    });

    const totalOutstanding = customers.reduce((acc, c) => acc + c.outstandingBalance, 0);

    res.json({
      totalOutstanding,
      count: customers.length,
      customers
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Profit and Loss Statement with full financial breakdown & date filtering
// Profit & Loss for a period (used by the P&L screens and the in-app assistant)
async function computeProfitAndLoss(startDate: Date, endDate: Date) {
  {

    const [orders, lorries, periodExpenses] = await Promise.all([
      prisma.order.findMany({
        where: {
          status: { not: 'CANCELLED' },
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        include: {
          items: {
            include: { product: true }
          },
          customer: true,
          lorry: {
            include: { route: true }
          },
          route: true,
          allocations: { select: { amount: true, payment: { select: { chequeStatus: true } } } },
          returns: { select: { productId: true, quantity: true, returnType: true, product: { select: { costPrice: true } } } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.lorry.findMany({
        include: { route: true }
      }),
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { lorry: true }
      })
    ]);

    let grossRevenue = 0;
    let discounts = 0;
    let netRevenue = 0;
    let cogs = 0;
    let freeIssueCost = 0;
    let totalUnitsSold = 0;
    let totalFreeUnits = 0;
    let cashCollected = 0;
    let returnsDeducted = 0;
    let resaleReturnsCost = 0;

    // Track product-level breakdown
    const productStatsMap = new Map<string, {
      productId: string;
      name: string;
      sku: string;
      category: string;
      unit: string;
      unitPrice: number;
      costPrice: number;
      unitsSold: number;
      unitsFree: number;
      revenue: number;
      cogs: number;
      freeCost: number;
      totalCost: number;
      grossProfit: number;
      margin: number;
    }>();

    // Track channel breakdown
    const channelMap = new Map<string, {
      id: string;
      channelName: string;
      subtext: string;
      billsCount: number;
      netRevenue: number;
      cogs: number;
      freeIssueCost: number;
      totalCost: number;
      grossProfit: number;
      margin: number;
    }>();

    // Initialize lorries in channel map
    for (const lorry of lorries) {
      channelMap.set(lorry.id, {
        id: lorry.id,
        channelName: lorry.vehicleNumber,
        subtext: `${lorry.driverName} • ${lorry.route?.name || 'Assigned Route'}`,
        billsCount: 0,
        netRevenue: 0,
        cogs: 0,
        freeIssueCost: 0,
        totalCost: 0,
        grossProfit: 0,
        margin: 0
      });
    }

    // Warehouse direct counter channel
    const COUNTER_CHANNEL_ID = 'warehouse-counter';
    channelMap.set(COUNTER_CHANNEL_ID, {
      id: COUNTER_CHANNEL_ID,
      channelName: 'Warehouse Sales Counter',
      subtext: 'Direct Counter & Walk-in Cash Sales',
      billsCount: 0,
      netRevenue: 0,
      cogs: 0,
      freeIssueCost: 0,
      totalCost: 0,
      grossProfit: 0,
      margin: 0
    });

    // Daily breakdown map
    const dailyMap = new Map<string, {
      date: string;
      revenue: number;
      cost: number;
      profit: number;
      margin: number;
    }>();

    for (const order of orders) {
      grossRevenue += order.subtotal;
      discounts += order.discountAmount;
      netRevenue += order.netTotal;
      cashCollected += billTimeCash(order);
      returnsDeducted += order.returnAmount || 0;

      const channelKey = order.lorryId || COUNTER_CHANNEL_ID;
      const channel = channelMap.get(channelKey);
      if (channel) {
        channel.billsCount += 1;
        channel.netRevenue += order.netTotal;
      }

      const dateKey = localYmd(order.createdAt);
      let dayStat = dailyMap.get(dateKey);
      if (!dayStat) {
        dayStat = { date: dateKey, revenue: 0, cost: 0, profit: 0, margin: 0 };
        dailyMap.set(dateKey, dayStat);
      }
      dayStat.revenue += order.netTotal;

      for (const item of order.items) {
        const prod = item.product;
        const soldQty = item.quantity;
        const freeQty = item.freeQuantity || 0;
        const itemCogs = soldQty * prod.costPrice;
        // Cost is NOT counted on free issues (free promotional units are acquired at Rs. 0.00 cost)
        const itemFreeCost = 0;
        const itemLineTotal = item.lineTotal;

        cogs += itemCogs;
        freeIssueCost += itemFreeCost;
        totalUnitsSold += soldQty;
        totalFreeUnits += freeQty;

        if (channel) {
          channel.cogs += itemCogs;
          channel.freeIssueCost += itemFreeCost;
          channel.totalCost += (itemCogs + itemFreeCost);
        }

        dayStat.cost += (itemCogs + itemFreeCost);

        // Product map
        let prodStat = productStatsMap.get(prod.id);
        if (!prodStat) {
          prodStat = {
            productId: prod.id,
            name: prod.name,
            sku: prod.sku,
            category: prod.category,
            unit: prod.unit,
            unitPrice: prod.unitPrice,
            costPrice: prod.costPrice,
            unitsSold: 0,
            unitsFree: 0,
            revenue: 0,
            cogs: 0,
            freeCost: 0,
            totalCost: 0,
            grossProfit: 0,
            margin: 0
          };
          productStatsMap.set(prod.id, prodStat);
        }

        prodStat.unitsSold += soldQty;
        prodStat.unitsFree += freeQty;
        prodStat.revenue += itemLineTotal;
        prodStat.cogs += itemCogs;
        prodStat.freeCost += itemFreeCost;
        prodStat.totalCost += (itemCogs + itemFreeCost);
      }

      // Good-condition (resale) returns go back into stock, so their cost comes off the cost of sales.
      // Damaged returns stay a loss: the revenue is reduced and the goods are not recovered.
      for (const ret of (order as any).returns || []) {
        if (ret.returnType !== 'RESALE') continue;
        const recovered = (ret.quantity || 0) * (ret.product?.costPrice || 0);
        if (recovered <= 0) continue;
        resaleReturnsCost += recovered;
        if (channel) {
          channel.cogs -= recovered;
          channel.totalCost -= recovered;
        }
        dayStat.cost -= recovered;
        const ps = productStatsMap.get(ret.productId);
        if (ps) {
          ps.cogs -= recovered;
          ps.totalCost -= recovered;
        }
      }
    }
    resaleReturnsCost = roundMoney(resaleReturnsCost);
    returnsDeducted = roundMoney(returnsDeducted);

    const totalCostOfSales = cogs + freeIssueCost - resaleReturnsCost;
    const grossProfit = netRevenue - totalCostOfSales;
    const grossProfitMargin = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;
    const markupPercentage = totalCostOfSales > 0 ? (grossProfit / totalCostOfSales) * 100 : 0;
    const chequesCollected = (orders as any[]).filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, o: any) => acc + o.netTotal, 0);
    const creditReceivables = (orders as any[]).reduce((acc: number, o: any) => {
      if (o.paymentMethod === 'CHEQUE') return acc;
      return acc + (o.balanceAmount !== undefined ? o.balanceAmount : Math.max(0, o.netTotal - (o.cashReceived || 0)));
    }, 0);

    // Process Operating Expenditures (OPEX)
    const totalExpenses = periodExpenses.reduce((acc, exp) => acc + exp.amount, 0);
    const netOperatingProfit = grossProfit - totalExpenses;
    const netProfitMargin = netRevenue > 0 ? (netOperatingProfit / netRevenue) * 100 : 0;

    let fleetExpenses = 0;
    let overheadExpenses = 0;
    const expenseCategoryMap = new Map<string, { category: string; amount: number; count: number }>();

    for (const exp of periodExpenses) {
      let catStat = expenseCategoryMap.get(exp.category);
      if (!catStat) {
        catStat = { category: exp.category, amount: 0, count: 0 };
        expenseCategoryMap.set(exp.category, catStat);
      }
      catStat.amount += exp.amount;
      catStat.count += 1;

      if (exp.lorryId) {
        fleetExpenses += exp.amount;
        const channel = channelMap.get(exp.lorryId);
        if (channel) {
          (channel as any).expenses = ((channel as any).expenses || 0) + exp.amount;
        }
      } else {
        overheadExpenses += exp.amount;
      }

      // Add expense to daily breakdown
      const dateKey = localYmd(exp.date);
      let dayStat = dailyMap.get(dateKey);
      if (!dayStat) {
        dayStat = { date: dateKey, revenue: 0, cost: 0, profit: 0, margin: 0 };
        dailyMap.set(dateKey, dayStat);
      }
      (dayStat as any).expenses = ((dayStat as any).expenses || 0) + exp.amount;
    }

    // Compute margins and net channel profit for channels
    const channelBreakdown = Array.from(channelMap.values()).map(c => {
      c.grossProfit = c.netRevenue - c.totalCost;
      c.margin = c.netRevenue > 0 ? (c.grossProfit / c.netRevenue) * 100 : 0;
      const channelExp = (c as any).expenses || 0;
      (c as any).expenses = channelExp;
      (c as any).netProfit = c.grossProfit - channelExp;
      return c;
    });

    // Compute margins for products & sort by profit descending
    const productBreakdown = Array.from(productStatsMap.values()).map(p => {
      p.grossProfit = p.revenue - p.totalCost;
      p.margin = p.revenue > 0 ? (p.grossProfit / p.revenue) * 100 : 0;
      return p;
    }).sort((a, b) => b.grossProfit - a.grossProfit);

    // Daily breakdown sorted by date
    const dailyBreakdown = Array.from(dailyMap.values()).map(d => {
      d.profit = d.revenue - d.cost;
      d.margin = d.revenue > 0 ? (d.profit / d.revenue) * 100 : 0;
      return d;
    }).sort((a, b) => a.date.localeCompare(b.date));

    return {
      period: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      },
      summary: {
        grossRevenue,
        discounts,
        returnsDeducted,
        netRevenue,
        cogs,
        freeIssueCost,
        resaleReturnsCost,
        totalCostOfSales,
        grossProfit,
        grossProfitMargin,
        markupPercentage,
        totalUnitsSold,
        totalFreeUnits,
        totalOrdersCount: orders.length,
        cashCollected,
        chequesCollected,
        creditReceivables,
        totalExpenses,
        netOperatingProfit,
        netProfitMargin,
        fleetExpenses,
        overheadExpenses
      },
      expensesByCategory: Array.from(expenseCategoryMap.values()),
      channelBreakdown,
      productBreakdown,
      dailyBreakdown
    };
  }
}

app.get('/api/reports/profit-and-loss', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));
    res.json(await computeProfitAndLoss(startDate, endDate));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 9. EXPENSES & OPERATIONAL EXPENDITURES (OPEX)
// ========================================================

// List expenses with date, category, lorry, payment method & search filters
app.get('/api/expenses', async (req: Request, res: Response) => {
  try {
    const { from, to, category, lorryId, paymentMethod, search } = req.query;
    const where: any = {};

    if (from || to) {
      where.date = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    if (category && typeof category === 'string' && category !== 'ALL') {
      where.category = category;
    }

    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId === 'OVERHEAD' ? null : lorryId;
    }

    if (paymentMethod && typeof paymentMethod === 'string' && paymentMethod !== 'ALL') {
      where.paymentMethod = paymentMethod;
    }

    if (search && typeof search === 'string') {
      where.OR = [
        { title: textMatch(search) },
        { expenseNumber: textMatch(search) },
        { referenceNumber: textMatch(search) },
        { paidTo: textMatch(search) },
        { notes: textMatch(search) }
      ];
    }

    const expenses = await prisma.expense.findMany({
      where,
      include: {
        lorry: {
          include: { route: true }
        },
        loading: true
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }]
    });

    res.json(expenses);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Expense Summary KPIs & Category Breakdown
app.get('/api/expenses/summary', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const [expenses, lorries] = await Promise.all([
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { lorry: true }
      }),
      prisma.lorry.findMany()
    ]);

    const totalAmount = expenses.reduce((acc, exp) => acc + exp.amount, 0);
    const totalCount = expenses.length;

    let fleetExpenses = 0;
    let overheadExpenses = 0;

    const categoryMap = new Map<string, { category: string; amount: number; count: number }>();
    const lorryMap = new Map<string, { lorryId: string; vehicleNumber: string; driverName: string; amount: number; count: number }>();
    const paymentMap = new Map<string, number>();

    for (const l of lorries) {
      lorryMap.set(l.id, {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        amount: 0,
        count: 0
      });
    }

    for (const exp of expenses) {
      // By category
      let cat = categoryMap.get(exp.category);
      if (!cat) {
        cat = { category: exp.category, amount: 0, count: 0 };
        categoryMap.set(exp.category, cat);
      }
      cat.amount += exp.amount;
      cat.count += 1;

      // By lorry / fleet
      if (exp.lorryId) {
        fleetExpenses += exp.amount;
        let lStat = lorryMap.get(exp.lorryId);
        if (lStat) {
          lStat.amount += exp.amount;
          lStat.count += 1;
        }
      } else {
        overheadExpenses += exp.amount;
      }

      // By payment method
      const currentPm = paymentMap.get(exp.paymentMethod) || 0;
      paymentMap.set(exp.paymentMethod, currentPm + exp.amount);
    }

    res.json({
      totalAmount,
      totalCount,
      fleetExpenses,
      overheadExpenses,
      byCategory: Array.from(categoryMap.values()).sort((a, b) => b.amount - a.amount),
      byLorry: Array.from(lorryMap.values()),
      byPaymentMethod: Array.from(paymentMap.entries()).map(([paymentMethod, amount]) => ({
        paymentMethod,
        amount
      }))
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single expense
app.get('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const expense = await prisma.expense.findUnique({
      where: { id },
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    if (!expense) {
      return res.status(404).json({ error: 'Expense record not found.' });
    }

    res.json(expense);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Record a new Expense
app.post('/api/expenses', async (req: Request, res: Response) => {
  try {
    const {
      category,
      title,
      amount,
      date,
      paymentMethod,
      referenceNumber,
      paidTo,
      notes,
      lorryId,
      loadingId
    } = req.body;

    if (!category || !title || amount === undefined || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      return res.status(400).json({ error: 'Valid category, title, and positive amount are required.' });
    }

    const expenseDate = date ? new Date(date) : new Date();
    const todayStr = localYmd(expenseDate).replace(/-/g, '');
    const countToday = await prisma.expense.count({
      where: {
        date: {
          gte: new Date(new Date(expenseDate).setHours(0, 0, 0, 0)),
          lte: new Date(new Date(expenseDate).setHours(23, 59, 59, 999))
        }
      }
    });
    const expenseNumber = `EXP-${todayStr}-${(countToday + 1).toString().padStart(4, '0')}`;

    // Auto-link the loading trip. A timestamped expense (rep app, possibly synced later) goes to the
    // trip it was spent on; a date-only office entry goes to the lorry's open loading.
    let finalLoadingId = loadingId || null;
    if (lorryId && !finalLoadingId && typeof date === 'string' && date.includes('T') && clientMoment(date)) {
      finalLoadingId = await loadingForMoment(prisma, lorryId, expenseDate);
    }
    if (lorryId && !finalLoadingId) {
      const activeLoading = await prisma.lorryLoading.findFirst({
        where: {
          lorryId,
          status: { in: ['LOADED', 'IN_TRANSIT'] }
        },
        orderBy: { date: 'desc' }
      });
      if (activeLoading) {
        finalLoadingId = activeLoading.id;
      }
    }

    const created = await prisma.expense.create({
      data: {
        expenseNumber,
        category: category.trim().toUpperCase(),
        title: title.trim(),
        amount: parseFloat(amount),
        date: expenseDate,
        paymentMethod: paymentMethod || 'CASH',
        referenceNumber: referenceNumber?.trim() || null,
        paidTo: paidTo?.trim() || null,
        notes: notes?.trim() || null,
        lorryId: lorryId || null,
        loadingId: finalLoadingId
      },
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    res.status(201).json(created);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update an Expense
app.put('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      category,
      title,
      amount,
      date,
      paymentMethod,
      referenceNumber,
      paidTo,
      notes,
      lorryId,
      loadingId
    } = req.body;

    const data: any = {};
    if (category !== undefined) data.category = category.trim().toUpperCase();
    if (title !== undefined) data.title = title.trim();
    if (amount !== undefined) {
      const numAmount = parseFloat(amount);
      if (isNaN(numAmount) || numAmount <= 0) {
        return res.status(400).json({ error: 'Amount must be a positive number.' });
      }
      data.amount = numAmount;
    }
    if (date !== undefined) data.date = new Date(date);
    if (paymentMethod !== undefined) data.paymentMethod = paymentMethod;
    if (referenceNumber !== undefined) data.referenceNumber = referenceNumber?.trim() || null;
    if (paidTo !== undefined) data.paidTo = paidTo?.trim() || null;
    if (notes !== undefined) data.notes = notes?.trim() || null;
    if (lorryId !== undefined) data.lorryId = lorryId || null;
    if (loadingId !== undefined) data.loadingId = loadingId || null;

    const updated = await prisma.expense.update({
      where: { id },
      data,
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete an Expense
app.delete('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.expense.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ success: true, message: 'Expense already removed or does not exist.' });
    }
    await prisma.expense.delete({
      where: { id }
    });
    res.json({ success: true, message: 'Expense record deleted.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ success: true, message: 'Expense already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 8. MANUFACTURING, BOM RECIPES & PRODUCTION RUNS
// ========================================================

// 1. List recipes with product and components
app.get('/api/manufacturing/recipes', async (req: Request, res: Response) => {
  try {
    const { search } = req.query;
    const where: any = {};
    if (search && typeof search === 'string') {
      where.OR = [
        { name: textMatch(search) },
        { code: textMatch(search) },
        { product: { name: textMatch(search) } }
      ];
    }

    const recipes = await prisma.recipe.findMany({
      where,
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        },
        _count: { select: { productionRuns: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(recipes);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 2. Get single recipe by ID
app.get('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const recipe = await prisma.recipe.findUniqueOrThrow({
      where: { id },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        },
        productionRuns: {
          take: 10,
          orderBy: { createdAt: 'desc' }
        }
      }
    });
    res.json(recipe);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

// 3. Create a new BOM Recipe
app.post('/api/manufacturing/recipes', async (req: Request, res: Response) => {
  try {
    const { name, productId, outputYield, estimatedOverheadCost, notes, items } = req.body;

    if (!name || !productId || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Recipe name, target finished product, and at least 1 raw material / component are required.' });
    }

    const count = await prisma.recipe.count();
    const code = `BOM-${(count + 1).toString().padStart(3, '0')}`;

    const recipe = await prisma.recipe.create({
      data: {
        code,
        name: name.trim(),
        productId,
        outputYield: parseInt(outputYield || 1, 10),
        estimatedOverheadCost: parseFloat(estimatedOverheadCost || 0),
        notes: notes?.trim() || null,
        items: {
          create: items.map((it: any) => ({
            componentProductId: it.componentProductId,
            quantity: parseFloat(it.quantity || 1),
            notes: it.notes?.trim() || null
          }))
        }
      },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    res.status(201).json(recipe);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 4. Update a BOM Recipe
app.put('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, productId, outputYield, estimatedOverheadCost, notes, items } = req.body;

    const data: any = {};
    if (name !== undefined) data.name = name.trim();
    if (productId !== undefined) data.productId = productId;
    if (outputYield !== undefined) data.outputYield = parseInt(outputYield, 10);
    if (estimatedOverheadCost !== undefined) data.estimatedOverheadCost = parseFloat(estimatedOverheadCost);
    if (notes !== undefined) data.notes = notes?.trim() || null;

    if (items && Array.isArray(items)) {
      // Replace items
      await prisma.recipeItem.deleteMany({ where: { recipeId: id } });
      data.items = {
        create: items.map((it: any) => ({
          componentProductId: it.componentProductId,
          quantity: parseFloat(it.quantity || 1),
          notes: it.notes?.trim() || null
        }))
      };
    }

    const updated = await prisma.recipe.update({
      where: { id },
      data,
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 5. Delete a Recipe
app.delete('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.recipe.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ success: true, message: 'Recipe already removed or does not exist.' });
    }
    await prisma.recipe.delete({ where: { id } });
    res.json({ success: true, message: 'Recipe removed successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ success: true, message: 'Recipe already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// 6. List Production Runs
app.get('/api/manufacturing/production-runs', async (req: Request, res: Response) => {
  try {
    const { recipeId, status, from, to } = req.query;
    const where: any = {};
    if (recipeId && typeof recipeId === 'string' && recipeId !== 'ALL') where.recipeId = recipeId;
    if (status && typeof status === 'string' && status !== 'ALL') where.status = status;
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(from as string);
      if (to) where.createdAt.lte = new Date(to as string);
    }

    const runs = await prisma.productionRun.findMany({
      where,
      include: {
        recipe: {
          include: { product: true }
        },
        items: {
          include: { product: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(runs);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 7. Get single Production Run
app.get('/api/manufacturing/production-runs/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const run = await prisma.productionRun.findUniqueOrThrow({
      where: { id },
      include: {
        recipe: {
          include: { product: true }
        },
        items: {
          include: { product: true }
        }
      }
    });
    res.json(run);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

// 8. Create & Execute a Production Run
app.post('/api/manufacturing/production-runs', async (req: Request, res: Response) => {
  try {
    const {
      recipeId,
      targetQuantity,
      actualQuantity,
      overheadCost,
      producedBy,
      notes,
      completeImmediately = true
    } = req.body;

    const plannedQty = parseInt(targetQuantity, 10);
    if (isNaN(plannedQty) || plannedQty <= 0) {
      return res.status(400).json({ error: 'Valid positive target quantity required.' });
    }

    const recipe = await prisma.recipe.findUniqueOrThrow({
      where: { id: recipeId },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    const outputQty = actualQuantity !== undefined ? parseInt(actualQuantity, 10) : plannedQty;
    const outputYield = recipe.outputYield || 1;
    const batchMultiplier = outputQty / outputYield;

    // Generate batch number BATCH-YYYYMMDD-XXXX
    const today = new Date();
    const dateStr = localYmd(today).replace(/-/g, '');
    const countToday = await prisma.productionRun.count({
      where: {
        createdAt: {
          gte: new Date(new Date().setHours(0, 0, 0, 0)),
          lte: new Date(new Date().setHours(23, 59, 59, 999))
        }
      }
    });
    const batchNumber = `BATCH-${dateStr}-${(countToday + 1).toString().padStart(4, '0')}`;

    // Calculate component quantities and costs
    let totalRawMaterialCost = 0;
    const itemsData = recipe.items.map((item) => {
      const requiredQty = item.quantity * batchMultiplier;
      const unitCost = item.componentProduct.costPrice || 0;
      const lineCost = requiredQty * unitCost;
      totalRawMaterialCost += lineCost;

      return {
        productId: item.componentProductId,
        plannedQuantity: requiredQty,
        actualQuantity: requiredQty,
        unitCost,
        lineCost
      };
    });

    const additionalOverhead = parseFloat(overheadCost !== undefined ? overheadCost : (recipe.estimatedOverheadCost * batchMultiplier)) || 0;
    const totalProductionCost = totalRawMaterialCost + additionalOverhead;
    const unitCost = outputQty > 0 ? (totalProductionCost / outputQty) : 0;

    const runStatus = completeImmediately ? 'COMPLETED' : 'IN_PROGRESS';

    // Execute in transaction
    const productionRun = await prisma.$transaction(async (tx) => {
      // Create ProductionRun record
      const run = await tx.productionRun.create({
        data: {
          batchNumber,
          recipeId,
          targetQuantity: plannedQty,
          actualQuantity: completeImmediately ? outputQty : 0,
          status: runStatus,
          totalRawMaterialCost,
          overheadCost: additionalOverhead,
          totalProductionCost,
          unitCost,
          producedBy: producedBy?.trim() || null,
          notes: notes?.trim() || null,
          startDate: today,
          completedAt: completeImmediately ? today : null,
          items: {
            create: itemsData
          }
        },
        include: {
          recipe: { include: { product: true } },
          items: { include: { product: true } }
        }
      });

      if (completeImmediately) {
        // 1. Deduct raw materials from warehouse stock
        for (const item of itemsData) {
          await tx.product.update({
            where: { id: item.productId },
            data: {
              currentStock: { decrement: Math.round((item.actualQuantity) * 10000) / 10000 }
            }
          });

          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'MANUFACTURING_CONSUMPTION',
              quantity: -(Math.round((item.actualQuantity) * 10000) / 10000),
              referenceId: batchNumber,
              notes: `Consumed in production batch ${batchNumber} for ${recipe.product.name}`
            }
          });
        }

        // 2. Add finished product to warehouse stock and update costPrice
        await tx.product.update({
          where: { id: recipe.productId },
          data: {
            currentStock: { increment: outputQty },
            // 4 decimals keeps per-gram costs (fillings) accurate
            costPrice: unitCost > 0 ? parseFloat(unitCost.toFixed(4)) : undefined
          }
        });

        await tx.stockMovement.create({
          data: {
            productId: recipe.productId,
            type: 'MANUFACTURING_OUTPUT',
            quantity: outputQty,
            referenceId: batchNumber,
            notes: `Manufactured ${outputQty} units in production batch ${batchNumber}`
          }
        });
      }

      return run;
    });

    res.status(201).json(productionRun);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 9. Complete an In-Progress Production Run
app.post('/api/manufacturing/production-runs/:id/complete', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { actualQuantity, notes } = req.body;

    const run = await prisma.productionRun.findUniqueOrThrow({
      where: { id },
      include: {
        recipe: { include: { product: true } },
        items: { include: { product: true } }
      }
    });

    if (run.status === 'COMPLETED') {
      return res.status(400).json({ error: 'Production run is already marked as completed.' });
    }

    const outputQty = actualQuantity !== undefined ? parseInt(actualQuantity, 10) : run.targetQuantity;
    const completedAt = new Date();

    const updatedRun = await prisma.$transaction(async (tx) => {
      // 1. Deduct raw materials
      for (const item of run.items) {
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: { decrement: Math.round((item.actualQuantity) * 10000) / 10000 }
          }
        });

        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'MANUFACTURING_CONSUMPTION',
            quantity: -(Math.round((item.actualQuantity) * 10000) / 10000),
            referenceId: run.batchNumber,
            notes: `Consumed in batch ${run.batchNumber}`
          }
        });
      }

      // 2. Add finished product
      await tx.product.update({
        where: { id: run.recipe.productId },
        data: {
          currentStock: { increment: outputQty },
          costPrice: run.unitCost > 0 ? parseFloat(run.unitCost.toFixed(4)) : undefined
        }
      });

      await tx.stockMovement.create({
        data: {
          productId: run.recipe.productId,
          type: 'MANUFACTURING_OUTPUT',
          quantity: outputQty,
          referenceId: run.batchNumber,
          notes: `Manufactured ${outputQty} units in batch ${run.batchNumber}`
        }
      });

      return tx.productionRun.update({
        where: { id },
        data: {
          status: 'COMPLETED',
          actualQuantity: outputQty,
          completedAt,
          notes: notes !== undefined ? notes : run.notes
        },
        include: {
          recipe: { include: { product: true } },
          items: { include: { product: true } }
        }
      });
    });

    res.json(updatedRun);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 9b. Correct a production run's overhead cost (e.g. a typing mistake).
// Recalculates the batch cost and unit cost, and the finished product's cost price when it still
// comes from this batch. Every report (P&L, product profit, stock value) reads that cost price, so
// they all pick up the correction. A filling made in this batch carries the new cost on to the
// later batches that used it.
app.put('/api/manufacturing/production-runs/:id/overhead', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const newOverhead = Number(req.body?.overheadCost);
    if (!Number.isFinite(newOverhead) || newOverhead < 0) {
      return res.status(400).json({ error: 'Enter a valid overhead cost (0 or more).' });
    }
    const round4 = (n: number) => Math.round(n * 10000) / 10000;
    const sameCost = (a: number, b: number) => Math.abs(round4(a) - round4(b)) < 0.0001;

    const result = await prisma.$transaction(async (tx) => {
      const run = await tx.productionRun.findUniqueOrThrow({ where: { id }, include: { recipe: true } });
      if (run.status === 'CANCELLED') throw new Error('This batch was cancelled, so its cost cannot be changed.');
      const oldOverhead = run.overheadCost || 0;
      const qty = run.actualQuantity > 0 ? run.actualQuantity : run.targetQuantity;
      const total = (run.totalRawMaterialCost || 0) + newOverhead;
      const newUnitCost = qty > 0 ? total / qty : 0;
      const stamp = `[${localYmd(new Date())}] Overhead corrected from ${oldOverhead.toFixed(2)} to ${newOverhead.toFixed(2)}`;

      await tx.productionRun.update({
        where: { id },
        data: {
          overheadCost: newOverhead,
          totalProductionCost: total,
          unitCost: newUnitCost,
          notes: run.notes ? `${run.notes}\n${stamp}` : stamp
        }
      });

      const updatedProducts: string[] = [];
      // Carry a changed batch unit cost to the product, and to later batches that used it as an ingredient.
      const carryCost = async (productId: string, oldUnit: number, newUnit: number, since: Date, depth: number) => {
        if (depth > 5 || sameCost(oldUnit, newUnit)) return;
        const prod = await tx.product.findUnique({ where: { id: productId } });
        if (prod && sameCost(prod.costPrice || 0, oldUnit) && newUnit > 0) {
          await tx.product.update({ where: { id: productId }, data: { costPrice: round4(newUnit) } });
          updatedProducts.push(prod.name);
        }
        const laterItems = await tx.productionRunItem.findMany({
          where: { productId, productionRun: { status: 'COMPLETED', createdAt: { gte: since } } },
          include: { productionRun: { include: { recipe: true } } }
        });
        for (const item of laterItems) {
          if (!sameCost(item.unitCost, oldUnit)) continue; // that batch used a different cost for this ingredient
          const lineCost = item.actualQuantity * newUnit;
          await tx.productionRunItem.update({ where: { id: item.id }, data: { unitCost: newUnit, lineCost } });
          const pr = item.productionRun;
          const raw = (pr.totalRawMaterialCost || 0) - (item.lineCost || 0) + lineCost;
          const prQty = pr.actualQuantity > 0 ? pr.actualQuantity : pr.targetQuantity;
          const prTotal = raw + (pr.overheadCost || 0);
          const prUnit = prQty > 0 ? prTotal / prQty : 0;
          await tx.productionRun.update({
            where: { id: pr.id },
            data: { totalRawMaterialCost: raw, totalProductionCost: prTotal, unitCost: prUnit }
          });
          if (pr.status === 'COMPLETED') await carryCost(pr.recipe.productId, pr.unitCost, prUnit, pr.createdAt, depth + 1);
        }
      };
      if (run.status === 'COMPLETED') await carryCost(run.recipe.productId, run.unitCost, newUnitCost, run.createdAt, 0);

      const updated = await tx.productionRun.findUniqueOrThrow({
        where: { id },
        include: { recipe: { include: { product: true } }, items: { include: { product: true } } }
      });
      return { ...updated, updatedProducts };
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 10. Cancel a Production Run
app.post('/api/manufacturing/production-runs/:id/cancel', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const run = await prisma.productionRun.findUniqueOrThrow({ where: { id } });
    if (run.status === 'COMPLETED') {
      return res.status(400).json({ error: 'Cannot cancel an already completed production run.' });
    }

    const updated = await prisma.productionRun.update({
      where: { id },
      data: { status: 'CANCELLED' }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 11. Manufacturing Summary Stats
app.get('/api/manufacturing/summary', async (_req: Request, res: Response) => {
  try {
    const [totalRuns, activeRecipes, completedRunsAgg] = await Promise.all([
      prisma.productionRun.count(),
      prisma.recipe.count(),
      prisma.productionRun.aggregate({
        where: { status: 'COMPLETED' },
        _sum: {
          actualQuantity: true,
          totalProductionCost: true
        }
      })
    ]);

    res.json({
      totalBatchesCount: totalRuns,
      totalUnitsManufactured: completedRunsAgg._sum.actualQuantity || 0,
      totalProductionCost: completedRunsAgg._sum.totalProductionCost || 0,
      activeRecipesCount: activeRecipes
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 8. GENERAL & BUSINESS SETTINGS
// ========================================================
// ========================================================
// 12. HR & PAYROLL MANAGEMENT (EMPLOYEES, ATTENDANCE, ADVANCES, PAYROLL)
// ========================================================

// 12.1 EMPLOYEES DIRECTORY
app.get('/api/hr/employees', async (req: Request, res: Response) => {
  try {
    // Automatically detect and sync sales reps and lorry drivers from fleet into staff directory
    await syncFleetAndRepsToEmployees();

    const { department, status, search } = req.query;
    const where: any = {};

    if (department && department !== 'ALL') {
      where.department = department;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.trim();
      where.OR = [
        { fullName: textMatch(q) },
        { callingName: textMatch(q) },
        { employeeNumber: textMatch(q) },
        { nicNumber: textMatch(q) },
        { phone: textMatch(q) },
        { designation: textMatch(q) }
      ];
    }

    const employees = await prisma.employee.findMany({
      where,
      orderBy: { employeeNumber: 'asc' },
      include: {
        salaryAdvances: {
          where: { status: 'PENDING' }
        }
      }
    });

    res.json(employees);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Explicit endpoint to trigger Fleet & Rep sync
app.post('/api/hr/employees/sync', async (_req: Request, res: Response) => {
  try {
    await syncFleetAndRepsToEmployees();
    const count = await prisma.employee.count();
    res.json({ success: true, message: 'Staff directory successfully synced with fleet & reps', totalEmployees: count });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const employee = await prisma.employee.findUniqueOrThrow({
      where: { id },
      include: {
        attendances: {
          take: 31,
          orderBy: { date: 'desc' }
        },
        salaryAdvances: {
          orderBy: { date: 'desc' }
        },
        payrolls: {
          take: 12,
          orderBy: { createdAt: 'desc' }
        }
      }
    });
    res.json(employee);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

app.post('/api/hr/employees', async (req: Request, res: Response) => {
  try {
    const {
      fullName,
      callingName,
      nicNumber,
      phone,
      address,
      designation,
      department,
      employmentType,
      joinDate,
      basicSalary,
      dailyRate,
      otHourlyRate,
      allowances,
      commissionRate,
      bankName,
      branchName,
      accountNumber,
      epfNumber,
      userId,
      lorryId,
      notes
    } = req.body;

    if (!fullName || !fullName.trim()) {
      return res.status(400).json({ error: 'Full name is required.' });
    }
    if (!phone || !phone.trim()) {
      return res.status(400).json({ error: 'Phone number is required.' });
    }
    if (!designation || !designation.trim()) {
      return res.status(400).json({ error: 'Designation / job role is required.' });
    }

    // Auto-generate employee number EMP-001, EMP-002...
    const countTotal = await prisma.employee.count();
    const employeeNumber = `EMP-${(countTotal + 1).toString().padStart(3, '0')}`;

    const newEmployee = await prisma.employee.create({
      data: {
        employeeNumber,
        fullName: fullName.trim(),
        callingName: callingName?.trim() || null,
        nicNumber: nicNumber?.trim() || null,
        phone: phone.trim(),
        address: address?.trim() || null,
        designation: designation.trim(),
        department: department || 'SALES_FLEET',
        employmentType: employmentType || 'FULL_TIME',
        joinDate: joinDate ? new Date(joinDate) : new Date(),
        status: 'ACTIVE',
        basicSalary: parseFloat(basicSalary) || 0.0,
        dailyRate: parseFloat(dailyRate) || 0.0,
        otHourlyRate: parseFloat(otHourlyRate) || 0.0,
        allowances: parseFloat(allowances) || 0.0,
        commissionRate: parseFloat(commissionRate) || 0.0,
        bankName: bankName?.trim() || null,
        branchName: branchName?.trim() || null,
        accountNumber: accountNumber?.trim() || null,
        epfNumber: epfNumber?.trim() || null,
        userId: userId || null,
        lorryId: lorryId || null,
        notes: notes?.trim() || null
      }
    });

    res.status(201).json(newEmployee);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      fullName,
      callingName,
      nicNumber,
      phone,
      address,
      designation,
      department,
      employmentType,
      joinDate,
      status,
      basicSalary,
      dailyRate,
      otHourlyRate,
      allowances,
      commissionRate,
      bankName,
      branchName,
      accountNumber,
      epfNumber,
      userId,
      lorryId,
      notes
    } = req.body;

    const updated = await prisma.employee.update({
      where: { id },
      data: {
        fullName: fullName !== undefined ? fullName.trim() : undefined,
        callingName: callingName !== undefined ? callingName.trim() : undefined,
        nicNumber: nicNumber !== undefined ? nicNumber.trim() : undefined,
        phone: phone !== undefined ? phone.trim() : undefined,
        address: address !== undefined ? address.trim() : undefined,
        designation: designation !== undefined ? designation.trim() : undefined,
        department: department !== undefined ? department : undefined,
        employmentType: employmentType !== undefined ? employmentType : undefined,
        joinDate: joinDate ? new Date(joinDate) : undefined,
        status: status !== undefined ? status : undefined,
        basicSalary: basicSalary !== undefined ? parseFloat(basicSalary) : undefined,
        dailyRate: dailyRate !== undefined ? parseFloat(dailyRate) : undefined,
        otHourlyRate: otHourlyRate !== undefined ? parseFloat(otHourlyRate) : undefined,
        allowances: allowances !== undefined ? parseFloat(allowances) : undefined,
        commissionRate: commissionRate !== undefined ? parseFloat(commissionRate) : undefined,
        bankName: bankName !== undefined ? bankName.trim() : undefined,
        branchName: branchName !== undefined ? branchName.trim() : undefined,
        accountNumber: accountNumber !== undefined ? accountNumber.trim() : undefined,
        epfNumber: epfNumber !== undefined ? epfNumber.trim() : undefined,
        userId: userId !== undefined ? userId : undefined,
        lorryId: lorryId !== undefined ? lorryId : undefined,
        notes: notes !== undefined ? notes.trim() : undefined
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payrollCount = await prisma.payroll.count({ where: { employeeId: id } });

    if (payrollCount > 0) {
      // Soft-delete to preserve payroll audit history
      const updated = await prisma.employee.update({
        where: { id },
        data: { status: 'TERMINATED' }
      });
      return res.json({ message: `Employee record archived and set to TERMINATED due to existing payroll history.`, employee: updated });
    }

    await prisma.employee.delete({ where: { id } });
    res.json({ message: 'Employee deleted successfully.' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// One attendance row per employee per day. Rows were keyed on midnight in whatever time zone the
// server ran in (UTC on Railway, Sri Lanka on desktop). Look for the day's row under either key so a
// re-mark updates it instead of adding a second row for the same day (which doubled worked days).
async function saveAttendance(employeeId: string, dateInput: unknown, fields: Record<string, any>) {
  const raw = dateInput ? String(dateInput) : '';
  const ymd = /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : localYmd(raw ? new Date(raw) : new Date());
  const [y, m, d] = ymd.split('-').map(Number);
  const localKey = new Date(y, m - 1, d, 0, 0, 0, 0);
  const utcKey = new Date(Date.UTC(y, m - 1, d));
  const existing = await prisma.attendance.findFirst({ where: { employeeId, date: { in: [localKey, utcKey] } } });
  if (existing) {
    return prisma.attendance.update({ where: { id: existing.id }, data: fields, include: { employee: true } });
  }
  return prisma.attendance.create({ data: { employeeId, date: localKey, ...fields }, include: { employee: true } });
}

// 12.2 DAILY ATTENDANCE
app.get('/api/hr/attendance', async (req: Request, res: Response) => {
  try {
    const { date } = req.query;
    const targetDate = date ? new Date(date as string) : new Date();
    targetDate.setHours(0, 0, 0, 0);

    const nextDate = new Date(targetDate);
    nextDate.setDate(nextDate.getDate() + 1);

    const [activeEmployees, attendances] = await Promise.all([
      prisma.employee.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { employeeNumber: 'asc' }
      }),
      prisma.attendance.findMany({
        where: {
          date: {
            gte: targetDate,
            lt: nextDate
          }
        },
        include: { employee: true }
      })
    ]);

    // Merge so every active employee has an entry for the day (marked or pending)
    const attendanceMap = new Map<string, any>(attendances.map((a: any) => [a.employeeId, a]));
    const merged = activeEmployees.map((emp: any) => {
      const record = attendanceMap.get(emp.id);
      return {
        employeeId: emp.id,
        employee: emp,
        attendanceId: record?.id || null,
        date: targetDate.toISOString(),
        status: record?.status || 'PRESENT',
        checkInTime: record?.checkInTime || '',
        checkOutTime: record?.checkOutTime || '',
        otHours: record?.otHours || 0.0,
        notes: record?.notes || ''
      };
    });

    res.json({
      date: targetDate.toISOString(),
      attendances: merged,
      summary: {
        total: activeEmployees.length,
        present: attendances.filter((a: any) => a.status === 'PRESENT').length,
        halfDay: attendances.filter((a: any) => a.status === 'HALF_DAY').length,
        absent: attendances.filter((a: any) => a.status === 'ABSENT').length,
        leave: attendances.filter((a: any) => a.status === 'LEAVE').length,
        unmarked: activeEmployees.length - attendances.length
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/hr/attendance', async (req: Request, res: Response) => {
  try {
    const { employeeId, date, status, checkInTime, checkOutTime, otHours, notes } = req.body;

    if (!employeeId) {
      return res.status(400).json({ error: 'Employee ID is required.' });
    }

    const record = await saveAttendance(employeeId, date, {
      status: status || 'PRESENT',
      checkInTime: checkInTime || null,
      checkOutTime: checkOutTime || null,
      otHours: parseFloat(otHours) || 0.0,
      notes: notes !== undefined ? (notes || null) : undefined
    });

    res.json(record);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/hr/attendance/bulk', async (req: Request, res: Response) => {
  try {
    const { date, records, markAllPresent } = req.body;
    let rowsToProcess = records;

    if (markAllPresent) {
      const activeEmployees = await prisma.employee.findMany({
        where: { status: 'ACTIVE' }
      });
      rowsToProcess = activeEmployees.map((emp: any) => ({
        employeeId: emp.id,
        status: 'PRESENT',
        otHours: 0,
        notes: 'Bulk marked present'
      }));
    }

    if (!Array.isArray(rowsToProcess) || rowsToProcess.length === 0) {
      return res.status(400).json({ error: 'No attendance records provided.' });
    }

    const saved: any[] = [];
    for (const r of rowsToProcess) {
      if (!r.employeeId) continue;
      const rec = await saveAttendance(r.employeeId, date, {
        status: r.status || 'PRESENT',
        checkInTime: r.checkInTime || null,
        checkOutTime: r.checkOutTime || null,
        otHours: parseFloat(r.otHours) || 0.0,
        notes: r.notes || null
      });
      saved.push(rec);
    }

    res.json({ message: `Successfully recorded attendance for ${saved.length} employees.`, count: saved.length });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.3 SALARY ADVANCES (WIRED TO OPEX & PAYROLL)
app.get('/api/hr/advances', async (req: Request, res: Response) => {
  try {
    const { employeeId, status } = req.query;
    const where: any = {};

    if (employeeId && employeeId !== 'ALL') {
      where.employeeId = employeeId;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    const advances = await prisma.salaryAdvance.findMany({
      where,
      include: { employee: true, payroll: true },
      orderBy: { date: 'desc' }
    });

    res.json(advances);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/hr/advances', async (req: Request, res: Response) => {
  try {
    const { employeeId, amount, date, reason, paymentMethod, notes, syncToExpense = true } = req.body;

    const advAmount = parseFloat(amount);
    if (!employeeId || isNaN(advAmount) || advAmount <= 0) {
      return res.status(400).json({ error: 'Valid employee and positive advance amount required.' });
    }

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    const todayStr = localYmd(new Date()).replace(/-/g, '');
    const countTotal = await prisma.salaryAdvance.count();
    const advanceNumber = `ADV-${todayStr}-${(countTotal + 1).toString().padStart(4, '0')}`;
    const advanceDate = date ? new Date(date) : new Date();

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create Salary Advance Record
      const newAdvance = await tx.salaryAdvance.create({
        data: {
          advanceNumber,
          employeeId,
          amount: advAmount,
          date: advanceDate,
          reason: reason?.trim() || 'Mid-month cash advance',
          paymentMethod: paymentMethod || 'CASH',
          status: 'PENDING',
          notes: notes?.trim() || null
        },
        include: { employee: true }
      });

      // 2. WIRED TO WHOLE APP: Auto-create Expense entry under SALARIES so cash outflow is tracked immediately
      if (syncToExpense) {
        const countExpensesToday = await tx.expense.count({
          where: {
            createdAt: {
              gte: new Date(new Date().setHours(0, 0, 0, 0))
            }
          }
        });
        const expenseNumber = `EXP-${todayStr}-${(countExpensesToday + 1).toString().padStart(4, '0')}`;

        await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary Advance: ${employee.fullName} (${advanceNumber})`,
            amount: advAmount,
            date: advanceDate,
            paymentMethod: paymentMethod || 'CASH',
            referenceNumber: advanceNumber,
            paidTo: employee.fullName,
            notes: `Salary advance issued to ${employee.designation} ${employee.fullName}. Reason: ${reason || 'N/A'}`,
            lorryId: employee.lorryId || null
          }
        });
      }

      return newAdvance;
    });

    res.status(201).json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/advances/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const advance = await prisma.salaryAdvance.findUniqueOrThrow({ where: { id } });

    if (advance.status === 'DEDUCTED') {
      return res.status(400).json({ error: 'Cannot delete advance that has already been deducted in a settled payroll.' });
    }

    // Delete advance and any auto-created expense linked via referenceNumber
    await prisma.$transaction(async (tx) => {
      await tx.expense.deleteMany({
        where: { referenceNumber: advance.advanceNumber }
      });
      await tx.salaryAdvance.delete({ where: { id } });
    });

    res.json({ message: `Salary advance ${advance.advanceNumber} voided successfully.` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.4 PAYROLL PROCESSING & AUTOMATIC COMMISSION / EXPENSE WIRING
app.get('/api/hr/payroll', async (req: Request, res: Response) => {
  try {
    const { month, year, employeeId } = req.query;
    const where: any = {};

    if (month) where.month = parseInt(month as string, 10);
    if (year) where.year = parseInt(year as string, 10);
    if (employeeId && employeeId !== 'ALL') where.employeeId = employeeId;

    const payrolls = await prisma.payroll.findMany({
      where,
      include: {
        employee: true,
        salaryAdvances: true
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(payrolls);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// PREVIEW SALARY CALCULATION FOR AN EMPLOYEE BEFORE FINALIZING
app.get('/api/hr/payroll/preview/:employeeId', async (req: Request, res: Response) => {
  try {
    const { employeeId } = req.params;
    const month = req.query.month ? parseInt(req.query.month as string, 10) : new Date().getMonth() + 1;
    const year = req.query.year ? parseInt(req.query.year as string, 10) : new Date().getFullYear();

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    // Date bounds for the month
    const startOfMonth = new Date(year, month - 1, 1);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // 1. Attendance aggregation
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId,
        date: { gte: startOfMonth, lte: endOfMonth }
      }
    });

    const workedDays = attendances.filter((a: any) => a.status === 'PRESENT').length + (attendances.filter((a: any) => a.status === 'HALF_DAY').length * 0.5);
    const absentDays = attendances.filter((a: any) => a.status === 'ABSENT').length;
    const leaveDays = attendances.filter((a: any) => a.status === 'LEAVE').length;
    const totalOtHours = attendances.reduce((acc: number, a: any) => acc + (a.otHours || 0), 0);

    // 2. Earnings calculation
    let basicSalary = employee.basicSalary;
    if (employee.employmentType === 'DAILY_WAGE' && employee.dailyRate > 0) {
      basicSalary = employee.dailyRate * workedDays;
    }

    const otAmount = totalOtHours * (employee.otHourlyRate || 0);
    const allowances = employee.allowances || 0;

    // 3. Sales Rep Commission Cross-Wiring
    let salesCommission = 0;
    let monthlySalesTotal = 0;
    if (employee.commissionRate > 0 && (employee.lorryId || employee.userId)) {
      // Commission is on the month's sales on the same basis as the rep's targets: bills (not cancelled)
      // after discounts, less returns charged back. A rep login is matched by rep; a driver by lorry.
      // (Was: lorry bills' netTotal, and with no lorry set there was no filter at all, so the whole
      // company's sales were used.)
      const linkedUser = employee.userId
        ? await prisma.user.findUnique({ where: { id: employee.userId }, select: { id: true, role: true, lorryId: true } })
        : null;
      const asRep = linkedUser && linkedUser.role === 'REP'
        ? { id: linkedUser.id, lorryId: linkedUser.lorryId || employee.lorryId || null }
        : null;
      const byLorry = !asRep && employee.lorryId ? employee.lorryId : null;

      if (asRep || byLorry) {
        const range = { gte: startOfMonth, lte: endOfMonth };
        const [mOrders, mReturns] = await Promise.all([
          prisma.order.findMany({
            where: { status: { not: 'CANCELLED' }, createdAt: range },
            select: { repId: true, lorryId: true, subtotal: true, discountAmount: true }
          }),
          prisma.orderReturn.findMany({
            where: { createdAt: range, order: { status: { not: 'CANCELLED' } } },
            select: { total: true, attributedLorryId: true, attributedRepId: true, sourceOrderId: true, order: { select: { lorryId: true } } }
          })
        ]);
        const ownsOrder = (o: any) => asRep ? orderBelongsToRep(o, asRep) : o.lorryId === byLorry;
        const ownsReturn = (r: any) => asRep
          ? returnBelongsToRep(r, asRep)
          : (r.attributedLorryId || ((r.sourceOrderId || r.attributedRepId) ? null : r.order?.lorryId)) === byLorry;
        const gross = mOrders.filter(ownsOrder).reduce((acc, o) => acc + Math.max(0, (o.subtotal || 0) - (o.discountAmount || 0)), 0);
        const rets = mReturns.filter(ownsReturn).reduce((acc, r) => acc + (r.total || 0), 0);
        monthlySalesTotal = roundMoney(Math.max(0, gross - rets));
        salesCommission = Math.round((monthlySalesTotal * employee.commissionRate) / 100);
      }
    }

    const grossEarnings = basicSalary + otAmount + allowances + salesCommission;

    // 4. Pending Salary Advances to deduct
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc: number, adv: any) => acc + adv.amount, 0);

    // 5. Statutory EPF / ETF (Sri Lankan standard)
    // Employee EPF: 8% of Basic
    // Employer EPF: 12% of Basic
    // Employer ETF: 3% of Basic
    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.03) : 0;

    const totalDeductions = advancesDeducted + epfDeduction;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    res.json({
      employee,
      period: { month, year },
      workedDays,
      absentDays,
      leaveDays,
      otHours: totalOtHours,
      basicSalary,
      otAmount,
      allowances,
      monthlySalesTotal,
      commissionRate: employee.commissionRate,
      salesCommission,
      grossEarnings,
      advancesDeducted,
      pendingAdvances,
      epfDeduction,
      employerEpf,
      employerEtf,
      otherDeductions: 0,
      totalDeductions,
      netPayable
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/hr/payroll/generate', async (req: Request, res: Response) => {
  try {
    const {
      employeeId,
      month,
      year,
      workedDays,
      absentDays,
      leaveDays,
      otHours,
      basicSalary,
      otAmount,
      allowances,
      salesCommission,
      performanceBonus,
      otherDeductions,
      paymentMethod = 'CASH',
      paymentStatus = 'PAID',
      notes,
      syncToExpense = true
    } = req.body;

    if (!employeeId || !month || !year) {
      return res.status(400).json({ error: 'Employee, month, and year are required.' });
    }

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    // Check if payroll already exists for this employee for this month/year
    const existing = await prisma.payroll.findFirst({
      where: { employeeId, month: parseInt(month, 10), year: parseInt(year, 10) }
    });
    if (existing) {
      return res.status(400).json({ error: `Payslip already generated for ${employee.fullName} for ${month}/${year} (${existing.payslipNumber}).` });
    }

    const parsedMonth = parseInt(month, 10);
    const parsedYear = parseInt(year, 10);
    const endOfMonth = new Date(parsedYear, parsedMonth, 0, 23, 59, 59, 999);

    const bSalary = parseFloat(basicSalary) || employee.basicSalary;
    const ot = parseFloat(otAmount) || 0;
    const allow = parseFloat(allowances) || 0;
    const comm = parseFloat(salesCommission) || 0;
    const bonus = parseFloat(performanceBonus) || 0;
    const otherDed = parseFloat(otherDeductions) || 0;

    const grossEarnings = bSalary + ot + allow + comm + bonus;

    // Find and deduct unsettled advances
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc: number, a: any) => acc + a.amount, 0);

    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.03) : 0;

    const totalDeductions = advancesDeducted + epfDeduction + otherDed;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    const dateStr = localYmd(new Date()).replace(/-/g, '');
    const countTotal = await prisma.payroll.count();
    const payslipNumber = `PAY-${parsedYear}${parsedMonth.toString().padStart(2, '0')}-${(countTotal + 1).toString().padStart(4, '0')}`;

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create Payroll record
      const payroll = await tx.payroll.create({
        data: {
          payslipNumber,
          employeeId,
          month: parsedMonth,
          year: parsedYear,
          workedDays: parseInt(workedDays, 10) || 0,
          absentDays: parseInt(absentDays, 10) || 0,
          leaveDays: parseInt(leaveDays, 10) || 0,
          otHours: parseFloat(otHours) || 0.0,
          basicSalary: bSalary,
          otAmount: ot,
          allowances: allow,
          salesCommission: comm,
          performanceBonus: bonus,
          grossEarnings,
          advancesDeducted,
          epfDeduction,
          employerEpf,
          employerEtf,
          otherDeductions: otherDed,
          totalDeductions,
          netPayable,
          paymentStatus,
          paymentMethod,
          paidAt: paymentStatus === 'PAID' ? new Date() : null,
          notes: notes?.trim() || null
        },
        include: { employee: true }
      });

      // 2. Mark pending advances as DEDUCTED and link to this payroll
      if (pendingAdvances.length > 0) {
        await tx.salaryAdvance.updateMany({
          where: { id: { in: pendingAdvances.map((a: any) => a.id) } },
          data: {
            status: 'DEDUCTED',
            payrollId: payroll.id
          }
        });
      }

      // 3. WIRED TO WHOLE APP: Auto-create business Expense if PAID
      if (paymentStatus === 'PAID' && syncToExpense && netPayable > 0) {
        const countTodayExp = await tx.expense.count({
          where: {
            createdAt: {
              gte: new Date(new Date().setHours(0, 0, 0, 0))
            }
          }
        });
        const expenseNumber = `EXP-${dateStr}-${(countTodayExp + 1).toString().padStart(4, '0')}`;

        const createdExpense = await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary: ${employee.fullName} (${parsedMonth}/${parsedYear})`,
            amount: netPayable,
            date: new Date(),
            paymentMethod,
            referenceNumber: payslipNumber,
            paidTo: employee.fullName,
            notes: `Monthly payroll ${payslipNumber} for ${employee.designation} ${employee.fullName}. Basic: ${bSalary}, Net: ${netPayable}`,
            lorryId: employee.lorryId || null
          }
        });

        await tx.payroll.update({
          where: { id: payroll.id },
          data: { expenseId: createdExpense.id }
        });
      }

      return payroll;
    });

    res.status(201).json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/hr/payroll/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payroll = await prisma.payroll.findUniqueOrThrow({
      where: { id },
      include: {
        employee: true,
        salaryAdvances: true
      }
    });
    res.json(payroll);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

app.put('/api/hr/payroll/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, paymentMethod } = req.body;

    const existing = await prisma.payroll.findUniqueOrThrow({
      where: { id },
      include: { employee: true }
    });

    const updated = await prisma.$transaction(async (tx) => {
      const payroll = await tx.payroll.update({
        where: { id },
        data: {
          paymentStatus: status,
          paymentMethod: paymentMethod || existing.paymentMethod,
          paidAt: status === 'PAID' ? new Date() : existing.paidAt
        },
        include: { employee: true }
      });

      // If transitioning to PAID and no expense exists yet, create OPEX record
      if (status === 'PAID' && !existing.expenseId && existing.netPayable > 0) {
        const dateStr = localYmd(new Date()).replace(/-/g, '');
        const countTodayExp = await tx.expense.count({
          where: {
            createdAt: { gte: new Date(new Date().setHours(0, 0, 0, 0)) }
          }
        });
        const expenseNumber = `EXP-${dateStr}-${(countTodayExp + 1).toString().padStart(4, '0')}`;

        const createdExpense = await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary: ${existing.employee.fullName} (${existing.month}/${existing.year})`,
            amount: existing.netPayable,
            date: new Date(),
            paymentMethod: paymentMethod || existing.paymentMethod || 'CASH',
            referenceNumber: existing.payslipNumber,
            paidTo: existing.employee.fullName,
            notes: `Payslip ${existing.payslipNumber} settled.`,
            lorryId: existing.employee.lorryId || null
          }
        });

        await tx.payroll.update({
          where: { id },
          data: { expenseId: createdExpense.id }
        });
      }

      return payroll;
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/payroll/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payroll = await prisma.payroll.findUniqueOrThrow({ where: { id } });

    await prisma.$transaction(async (tx) => {
      // Revert attached salary advances back to PENDING so they can be re-deducted
      await tx.salaryAdvance.updateMany({
        where: { payrollId: id },
        data: {
          status: 'PENDING',
          payrollId: null
        }
      });

      // Remove auto-created expense if exists
      if (payroll.expenseId) {
        await tx.expense.deleteMany({ where: { id: payroll.expenseId } });
      }
      await tx.expense.deleteMany({ where: { referenceNumber: payroll.payslipNumber } });

      await tx.payroll.delete({ where: { id } });
    });

    res.json({ message: `Payslip ${payroll.payslipNumber} deleted. Attached salary advances unlinked back to PENDING.` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.5 HR DASHBOARD SUMMARY
app.get('/api/hr/summary', async (_req: Request, res: Response) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const currentMonth = new Date().getMonth() + 1;
    const currentYear = new Date().getFullYear();

    const [employees, todayAttendances, pendingAdvances, monthPayrolls] = await Promise.all([
      prisma.employee.findMany(),
      prisma.attendance.findMany({
        where: { date: { gte: today, lt: tomorrow } }
      }),
      prisma.salaryAdvance.findMany({
        where: { status: 'PENDING' }
      }),
      prisma.payroll.findMany({
        where: { month: currentMonth, year: currentYear }
      })
    ]);

    const activeEmployees = employees.filter((e: any) => e.status === 'ACTIVE');
    const todayPresentCount = todayAttendances.filter((a: any) => a.status === 'PRESENT').length;
    const todayAbsentCount = todayAttendances.filter((a: any) => a.status === 'ABSENT').length;
    const pendingAdvancesTotal = pendingAdvances.reduce((acc: number, a: any) => acc + a.amount, 0);
    const currentMonthPayrollTotal = monthPayrolls.reduce((acc: number, p: any) => acc + p.netPayable, 0);

    const departmentCounts: Record<string, number> = {};
    for (const e of activeEmployees) {
      departmentCounts[e.department] = (departmentCounts[e.department] || 0) + 1;
    }

    res.json({
      totalEmployees: employees.length,
      activeEmployees: activeEmployees.length,
      todayPresentCount,
      todayAbsentCount,
      pendingAdvancesTotal,
      currentMonthPayrollTotal,
      departmentCounts
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/settings', async (_req: Request, res: Response) => {
  res.json(await getSettings());
});

app.put('/api/settings', async (req: Request, res: Response) => {
  try {
    const current = await getSettings();
    const allowed = Object.keys(defaultSettings);
    const changes = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => allowed.includes(k)));
    await saveSettings({ ...current, ...changes });
    res.json(await getSettings());
  } catch (error: any) {
    console.error('Error saving settings:', error);
    res.status(500).json({ error: 'Could not save the settings: ' + (error.message || 'database error') });
  }
});

// ========================================================
// LIVE REP GPS LOCATION TRACKING
// ========================================================
app.post('/api/rep-locations', async (req: Request, res: Response) => {
  try {
    const {
      userId,
      lorryId,
      latitude,
      longitude,
      accuracy,
      speed,
      recordedAt
    } = req.body;

    if (!userId || latitude === undefined || longitude === undefined) {
      return res.status(400).json({ error: 'userId, latitude, and longitude are required.' });
    }

    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);
    if (isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ error: 'Invalid coordinates.' });
    }

    const parsedSpeed = speed !== undefined && speed !== null ? parseFloat(speed) : null;
    const parsedAccuracy = accuracy !== undefined && accuracy !== null ? parseFloat(accuracy) : null;
    const timestamp = recordedAt ? new Date(recordedAt) : new Date();

    const existingUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true }
    });
    if (!existingUser) {
      return res.status(404).json({
        error: 'Rep user record not found. Please log out and log in again.',
        code: 'USER_NOT_FOUND'
      });
    }

    let validLorryId: string | null = null;
    if (lorryId) {
      const existingLorry = await prisma.lorry.findUnique({
        where: { id: lorryId },
        select: { id: true }
      });
      validLorryId = existingLorry ? existingLorry.id : null;
    }

    const [updatedUser, locRecord] = await prisma.$transaction([
      prisma.user.update({
        where: { id: userId },
        data: {
          lastLatitude: lat,
          lastLongitude: lng,
          lastSpeed: parsedSpeed,
          lastLocationAt: timestamp
        }
      }),
      prisma.repLocation.create({
        data: {
          userId,
          lorryId: validLorryId,
          latitude: lat,
          longitude: lng,
          accuracy: parsedAccuracy,
          speed: parsedSpeed,
          recordedAt: timestamp
        }
      })
    ]);

    res.json({
      userId: updatedUser.id,
      repName: updatedUser.fullName,
      latitude: updatedUser.lastLatitude,
      longitude: updatedUser.lastLongitude,
      speed: updatedUser.lastSpeed,
      lastLocationAt: updatedUser.lastLocationAt,
      locationId: locRecord.id
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/rep-locations', async (_req: Request, res: Response) => {
  try {
    const reps = await prisma.user.findMany({
      where: {
        role: 'REP'
      },
      select: {
        id: true,
        username: true,
        fullName: true,
        phone: true,
        lorryId: true,
        lorry: {
          select: {
            id: true,
            vehicleNumber: true,
            driverName: true,
            route: { select: { id: true, name: true } }
          }
        },
        lastLatitude: true,
        lastLongitude: true,
        lastSpeed: true,
        lastLocationAt: true
      },
      orderBy: { lastLocationAt: 'desc' }
    });
    res.json(reps);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// In-app assistant (admins only), built in: no AI service or API key
registerAssistantRoutes(app, { prisma, localYmd, splitBillAtBilling, computeLoadingTotals, isBillTimeCheque, textMatch, computeProfitAndLoss, settlementSummary });

// ========================================================
// SERVE PRODUCTION FRONTEND (RAILWAY / WEB HOSTING)
// ========================================================
const distPath = path.join(__dirname, '../dist');
if (fs.existsSync(distPath)) {
  console.log(`[Express] Serving static web bundle from ${distPath}`);
  app.use(express.static(distPath));

  app.get('*', (req: Request, res: Response) => {
    if (!req.path.startsWith('/api')) {
      res.sendFile(path.join(distPath, 'index.html'));
    }
  });
}

async function seedIfEmpty() {
  try {
    // Only ensure a default Administrator exists if no users exist in the database
    const userCount = await prisma.user.count();
    if (userCount === 0) {
      console.log('[System Init] Clean database detected. Creating initial administrator account...');
      await prisma.user.create({
        data: {
          username: 'admin',
          password: 'admin123',
          fullName: 'Administrator',
          role: 'ADMIN'
        }
      });
      console.log('[System Init] Default admin user initialized: admin / admin123');
    }
  } catch (err) {
    console.error('[System Init] User init check skipped:', err);
  }
}

// One-time fill for bills and returns saved before reps were stored on them:
// assign them to the rep currently assigned to that lorry (only when exactly one rep has it).
async function backfillBillReps() {
  try {
    const reps = await prisma.user.findMany({ where: { role: 'REP', lorryId: { not: null } }, select: { id: true, lorryId: true } });
    const repsPerLorry = new Map<string, string[]>();
    reps.forEach(r => repsPerLorry.set(r.lorryId!, [...(repsPerLorry.get(r.lorryId!) || []), r.id]));
    let orders = 0;
    let returns = 0;
    for (const [lorryId, ids] of repsPerLorry) {
      if (ids.length !== 1) continue;
      orders += (await prisma.order.updateMany({ where: { repId: null, lorryId }, data: { repId: ids[0] } })).count;
      returns += (await prisma.orderReturn.updateMany({ where: { attributedRepId: null, attributedLorryId: lorryId }, data: { attributedRepId: ids[0] } })).count;
      returns += (await prisma.orderReturn.updateMany({ where: { attributedRepId: null, attributedLorryId: null, order: { lorryId } }, data: { attributedRepId: ids[0] } })).count;
    }
    if (orders || returns) console.log(`[System Init] Linked ${orders} bills and ${returns} returns to reps`);
  } catch (err) {
    console.error('[System Init] Rep backfill skipped:', err);
  }
}

ensureSchemaUpgrades()
  // Join open gate passes left by older versions before taking requests
  .then(() => mergeOpenLoadings().catch(err => console.error('[Gate Pass] Merge skipped:', err)))
  .finally(() => {
  app.listen(Number(PORT), HOST, async () => {
    console.log(`[Express Backend] Distributor Server active on http://${HOST}:${PORT}`);
    await seedIfEmpty();
    await syncFleetAndRepsToEmployees();
    await backfillBillReps();
  });
});
