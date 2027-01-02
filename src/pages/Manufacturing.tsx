import React, { useState, useEffect, useMemo } from 'react';
import {
  Factory,
  Plus,
  Layers,
  Sparkles,
  Boxes,
  CheckCircle2,
  AlertCircle,
  X,
  PackageCheck,
  Trash2,
  Check,
  Edit2,
  Pencil,
  PieChart,
  BarChart3,
  Scale,
  Filter,
  Printer,
  Calendar,
  ArrowRight,
  ChevronRight,
  Eye,
  Croissant
} from 'lucide-react';
import { Recipe, ProductionRun, Product, ManufacturingSummary } from '../types';
import { ManufacturingService, ProductService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { ProductModal } from '../components/ProductModal';
import {
  isGramUnit,
  isKgUnit,
  isWeightUnit,
  formatIngredientQty,
  convertToInventoryBaseQty
} from '../utils/weightUnits';
import { useLiveRefresh } from '../hooks/useLiveRefresh';
import { printReceiptElement } from '../utils/printHelper';
import sunbakersLogo from '../assets/sunbakers-logo.png';

interface RecipeRowItem {
  componentProductId: string;
  quantity: string | number;
  unit: string;
  /** RAW = raw material / packaging, FILLING = bakery filling made from raw materials */
  kind?: 'RAW' | 'FILLING';
}

interface ManufacturingProps {
  isActive?: boolean;
}

export const Manufacturing: React.FC<ManufacturingProps> = ({ isActive }) => {
  const { formatMoney } = useCurrency();

  // Active Tab
  const [activeTab, setActiveTab] = useState<'RUNS' | 'RECIPES' | 'FILLINGS' | 'MATERIALS' | 'USAGE'>('RUNS');

  // Produce Material Usage Filters & View State
  const [selectedProduceId, setSelectedProduceId] = useState<string>('ALL');
  const [usagePeriod, setUsagePeriod] = useState<'ALL' | 'TODAY' | '7D' | '30D'>('ALL');
  const [recipeDisplayMode, setRecipeDisplayMode] = useState<Record<string, 'BATCH' | 'UNIT'>>({});

  // Core Data
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [productionRuns, setProductionRuns] = useState<ProductionRun[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [summary, setSummary] = useState<ManufacturingSummary | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  // Modals
  const [isRunModalOpen, setIsRunModalOpen] = useState<boolean>(false);
  const [isRecipeModalOpen, setIsRecipeModalOpen] = useState<boolean>(false);
  const [editingRecipe, setEditingRecipe] = useState<Recipe | null>(null);
  const [selectedRunDetail, setSelectedRunDetail] = useState<ProductionRun | null>(null);
  // Correcting a wrongly entered batch overhead
  const [overheadEdit, setOverheadEdit] = useState<string | null>(null);
  const [savingOverhead, setSavingOverhead] = useState<boolean>(false);
  const [overheadResult, setOverheadResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [batchPrintFormat, setBatchPrintFormat] = useState<'80mm' | 'a4'>('a4');
  const [isRawMaterialModalOpen, setIsRawMaterialModalOpen] = useState<boolean>(false);
  const [editingRawMaterial, setEditingRawMaterial] = useState<Product | null>(null);

  // Notifications
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Form: Run Production
  const [runRecipeId, setRunRecipeId] = useState<string>('');
  const [runTargetQty, setRunTargetQty] = useState<string>('100');
  const [runOverhead, setRunOverhead] = useState<string>('0');
  const [runOverheadMode, setRunOverheadMode] = useState<'FIXED' | 'PERCENT'>('FIXED');
  // Until the user types their own overhead, the run uses the recipe's "Est. Overhead Cost per Batch" scaled to the quantity
  const [runOverheadEdited, setRunOverheadEdited] = useState<boolean>(false);
  const [runProducedBy, setRunProducedBy] = useState<string>('Production Line 1');
  const [runNotes, setRunNotes] = useState<string>('');
  const [submittingRun, setSubmittingRun] = useState<boolean>(false);

  // Form: New Recipe
  const [recipeName, setRecipeName] = useState<string>('');
  const [recipeProductId, setRecipeProductId] = useState<string>('');
  const [recipeYield, setRecipeYield] = useState<string>('1');
  const [recipeOverhead, setRecipeOverhead] = useState<string>('0');
  const [recipeOverheadMode, setRecipeOverheadMode] = useState<'FIXED' | 'PERCENT'>('FIXED');
  const [recipeNotes, setRecipeNotes] = useState<string>('');
  const [recipeItems, setRecipeItems] = useState<RecipeRowItem[]>([
    { componentProductId: '', quantity: '', unit: 'KG' }
  ]);
  const [submittingRecipe, setSubmittingRecipe] = useState<boolean>(false);
  // Recipe modal mode: finished product BOM, or a filling (made from raw materials)
  const [recipeMode, setRecipeMode] = useState<'PRODUCT' | 'FILLING'>('PRODUCT');
  const [recipeYieldUnit, setRecipeYieldUnit] = useState<'KG' | 'g'>('KG');

  // Filter completed runs by period
  const periodFilteredRuns = useMemo(() => {
    const now = new Date();
    return productionRuns.filter((run) => {
      if (run.status !== 'COMPLETED') return false;
      if (usagePeriod === 'ALL') return true;
      const runDate = new Date(run.createdAt);
      if (usagePeriod === 'TODAY') {
        return runDate.toDateString() === now.toDateString();
      }
      if (usagePeriod === '7D') {
        const sevenDaysAgo = new Date();
        sevenDaysAgo.setDate(now.getDate() - 7);
        return runDate >= sevenDaysAgo;
      }
      if (usagePeriod === '30D') {
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(now.getDate() - 30);
        return runDate >= thirtyDaysAgo;
      }
      return true;
    });
  }, [productionRuns, usagePeriod]);

  // Aggregate Material Usage for each finished produce / recipe
  const produceUsageStats = useMemo(() => {
    return recipes.map((recipe) => {
      const finishedProduct =
        recipe.product || products.find((p) => p.id === recipe.productId);
      const runs = periodFilteredRuns.filter((r) => r.recipeId === recipe.id);
      const totalUnitsProduced = runs.reduce(
        (sum, r) => sum + (r.actualQuantity || r.targetQuantity || 0),
        0
      );
      const totalBatches = runs.length;

      // Calculate ingredient details
      const ingredients = recipe.items.map((item) => {
        const comp =
          item.componentProduct ||
          products.find((p) => p.id === item.componentProductId);
        const unitQty = (item.quantity || 0) / (recipe.outputYield || 1);
        const rate = comp?.costPrice || 0;
        const costPerProduce = unitQty * rate;

        // Total actual consumption across runs
        let totalConsumed = 0;
        let totalCost = 0;

        runs.forEach((run) => {
          const runItem = run.items?.find(
            (ri) => ri.productId === item.componentProductId
          );
          if (runItem) {
            const qty = runItem.actualQuantity || runItem.plannedQuantity || 0;
            totalConsumed += qty;
            totalCost += runItem.lineCost || qty * (runItem.unitCost || rate);
          } else {
            const runUnits = run.actualQuantity || run.targetQuantity || 0;
            const computedQty = unitQty * runUnits;
            totalConsumed += computedQty;
            totalCost += computedQty * rate;
          }
        });

        return {
          itemId: item.id,
          componentId: item.componentProductId,
          componentName: comp?.name || 'Raw Material',
          componentSku: comp?.sku || '',
          unit: comp?.unit || 'KG',
          currentStock: comp?.currentStock || 0,
          rate,
          unitQty,
          costPerProduce,
          totalConsumed,
          totalCost
        };
      });

      const totalMaterialCostStandard = ingredients.reduce(
        (sum, ing) => sum + ing.costPerProduce,
        0
      );
      const totalPeriodSpend = ingredients.reduce(
        (sum, ing) => sum + ing.totalCost,
        0
      );

      return {
        recipeId: recipe.id,
        recipeCode: recipe.code,
        recipeName: recipe.name,
        recipeYield: recipe.outputYield,
        productId: recipe.productId,
        productName: finishedProduct?.name || recipe.name,
        productSku: finishedProduct?.sku || '',
        productUnit: finishedProduct?.unit || 'Units',
        totalBatches,
        totalUnitsProduced,
        totalPeriodSpend,
        totalMaterialCostStandard,
        ingredients,
        runs
      };
    });
  }, [recipes, products, periodFilteredRuns]);

  // Selected produce stats (if single produce chosen)
  const currentProduceStat = useMemo(() => {
    if (selectedProduceId === 'ALL') return null;
    return (
      produceUsageStats.find(
        (p) => p.productId === selectedProduceId || p.recipeId === selectedProduceId
      ) || null
    );
  }, [produceUsageStats, selectedProduceId]);

  useLiveRefresh(() => {
    loadAllData();
  }, { isActive });

  useEffect(() => {
    loadAllData();
  }, []);

  // Close the overhead editor whenever another batch is opened
  useEffect(() => {
    setOverheadEdit(null);
    setOverheadResult(null);
  }, [selectedRunDetail?.id]);

  const saveOverheadCorrection = async () => {
    if (!selectedRunDetail || overheadEdit === null) return;
    const value = parseFloat(overheadEdit);
    if (isNaN(value) || value < 0) {
      setOverheadResult({ ok: false, text: 'Enter a valid overhead cost (0 or more).' });
      return;
    }
    try {
      setSavingOverhead(true);
      const updated = await ManufacturingService.updateProductionRunOverhead(selectedRunDetail.id, value);
      setSelectedRunDetail(updated);
      setOverheadEdit(null);
      const changed = updated.updatedProducts?.length
        ? ` Cost price updated for: ${updated.updatedProducts.join(', ')}. All reports now use the corrected cost.`
        : '';
      const text = `Overhead for ${updated.batchNumber} corrected to ${formatMoney(value)}.${changed}`;
      setSuccessMessage(text);
      setOverheadResult({ ok: true, text });
      await loadAllData();
    } catch (err: any) {
      setOverheadResult({ ok: false, text: err.response?.data?.error || err.message || 'Failed to update the overhead cost.' });
    } finally {
      setSavingOverhead(false);
    }
  };

  const loadAllData = async () => {
    try {
      setLoading(true);
      const [recList, runList, prodList, sumData] = await Promise.all([
        ManufacturingService.getRecipes(),
        ManufacturingService.getProductionRuns(),
        ProductService.getAll(),
        ManufacturingService.getSummary()
      ]);

      setRecipes(recList);
      setProductionRuns(runList);
      setProducts(prodList);
      setSummary(sumData);

      if (recList.length > 0 && !runRecipeId) {
        setRunRecipeId(recList[0].id);
      }
    } catch (err: any) {
      setErrorMessage(err.message || 'Failed to load manufacturing data.');
    } finally {
      setLoading(false);
    }
  };

  // Open Run Modal for a specific recipe
  const openRunModalWithRecipe = (recId: string) => {
    setRunRecipeId(recId);
    const rec = recipes.find((r) => r.id === recId);
    // Fillings are produced by weight (grams): default to one standard batch
    setRunTargetQty(rec?.product?.isFilling ? String(rec.outputYield || 1000) : '100');
    setRunOverhead('0');
    setRunOverheadMode('FIXED');
    setIsRunModalOpen(true);
  };

  // Handle Execute Production Run
  const handleExecuteRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!runRecipeId || !runTargetQty || parseInt(runTargetQty, 10) <= 0) {
      setErrorMessage('Please select a valid recipe and enter a positive quantity.');
      return;
    }

    try {
      setSubmittingRun(true);
      setErrorMessage(null);

      const targetQty = parseInt(runTargetQty, 10);
      const overhead = computedRunOverhead;

      const created = await ManufacturingService.createProductionRun({
        recipeId: runRecipeId,
        targetQuantity: targetQty,
        actualQuantity: targetQty,
        overheadCost: overhead,
        producedBy: runProducedBy.trim() || undefined,
        notes: runNotes.trim() || undefined,
        completeImmediately: true
      });

      setSuccessMessage(
        `Batch ${created.batchNumber} completed! Added ${created.actualQuantity} units of ${created.recipe?.product?.name || 'Finished Goods'} to Central Warehouse stock.`
      );
      setIsRunModalOpen(false);
      await loadAllData();
    } catch (err: any) {
      setErrorMessage(err.response?.data?.error || err.message || 'Failed to execute production batch.');
    } finally {
      setSubmittingRun(false);
    }
  };

  // Recipe Component Row Handlers
  const addRecipeRow = (kind: 'RAW' | 'FILLING' = 'RAW') => {
    setRecipeItems([...recipeItems, { componentProductId: '', quantity: '', unit: 'KG', kind }]);
  };

  const removeRecipeRow = (idx: number) => {
    setRecipeItems(recipeItems.filter((_, i) => i !== idx));
  };

  const updateRecipeRow = (idx: number, field: keyof RecipeRowItem, val: any) => {
    const updated = [...recipeItems];
    if (field === 'componentProductId') {
      const comp = products.find(r => r.id === val);
      const isWeight = comp && (isGramUnit(comp.unit) || isKgUnit(comp.unit));
      const defaultUnit = isWeight ? 'KG' : (comp?.unit || 'Unit');
      updated[idx] = {
        ...updated[idx],
        componentProductId: val,
        unit: defaultUnit
      };
    } else {
      updated[idx] = { ...updated[idx], [field]: val };
    }
    setRecipeItems(updated);
  };

  // Open Create Recipe Modal
  const openCreateRecipeModal = (mode?: unknown) => {
    const isFillingMode = mode === 'FILLING';
    setRecipeMode(isFillingMode ? 'FILLING' : 'PRODUCT');
    setRecipeYieldUnit('KG');
    setEditingRecipe(null);
    setRecipeName('');
    setRecipeProductId('');
    setRecipeYield(isFillingMode ? '5' : '1');
    setRecipeOverhead('0');
    setRecipeOverheadMode('FIXED');
    setRecipeNotes('');
    setRecipeItems([{ componentProductId: '', quantity: '', unit: 'KG' }]);
    setIsRecipeModalOpen(true);
  };

  // Open Edit Recipe Modal
  const openEditRecipeModal = (recipe: Recipe) => {
    const isFillingRecipe = Boolean(recipe.product?.isFilling);
    setRecipeMode(isFillingRecipe ? 'FILLING' : 'PRODUCT');
    setEditingRecipe(recipe);
    setRecipeName(recipe.name);
    setRecipeProductId(recipe.productId);
    if (isFillingRecipe && isGramUnit(recipe.product?.unit)) {
      const grams = recipe.outputYield || 0;
      const inKg = grams >= 1000 && grams % 100 === 0;
      setRecipeYieldUnit(inKg ? 'KG' : 'g');
      setRecipeYield(inKg ? String(grams / 1000) : String(grams || 1));
    } else {
      setRecipeYieldUnit('KG');
      setRecipeYield(String(recipe.outputYield || 1));
    }
    setRecipeOverhead(String(recipe.estimatedOverheadCost || 0));
    setRecipeOverheadMode('FIXED');
    setRecipeNotes(recipe.notes || '');

    if (recipe.items && recipe.items.length > 0) {
      setRecipeItems(
        recipe.items.map((it) => {
          const comp =
            it.componentProduct ||
            rawMaterials.find((r) => r.id === it.componentProductId) ||
            products.find((p) => p.id === it.componentProductId);

          const kind: 'RAW' | 'FILLING' = comp?.isFilling ? 'FILLING' : 'RAW';
          if (comp && isGramUnit(comp.unit)) {
            // Check if it was saved in KG
            const noteMatch = it.notes?.match(/^([\d.]+)\s*KG$/i);
            if (noteMatch) {
              return {
                componentProductId: it.componentProductId,
                quantity: noteMatch[1],
                unit: 'KG',
                kind
              };
            }
            if (it.quantity >= 1000) {
              return {
                componentProductId: it.componentProductId,
                quantity: (it.quantity / 1000).toString(),
                unit: 'KG',
                kind
              };
            }
            return {
              componentProductId: it.componentProductId,
              quantity: it.quantity.toString(),
              unit: 'g',
              kind
            };
          }

          return {
            componentProductId: it.componentProductId,
            quantity: it.quantity.toString(),
            unit: comp?.unit || 'Unit',
            kind
          };
        })
      );
    } else {
      setRecipeItems([{ componentProductId: '', quantity: '', unit: 'KG' }]);
    }
    setIsRecipeModalOpen(true);
  };

  // Handle Save Recipe (Create or Update)
  const handleSaveRecipe = async (e: React.FormEvent) => {
    e.preventDefault();
    const isFillingMode = recipeMode === 'FILLING';
    // A new filling creates its own stock item on save, so it has no product yet
    const isNewFilling = isFillingMode && !editingRecipe;
    if (!recipeName.trim() || (!recipeProductId && !isNewFilling)) {
      setErrorMessage(isFillingMode ? 'Filling name is required.' : 'Recipe name and finished product are required.');
      return;
    }

    // Fillings are stocked in grams: convert the batch output to grams
    const yieldNum = parseFloat(recipeYield || '1') || 0;
    const outputYield = isFillingMode
      ? Math.round(recipeYieldUnit === 'KG' ? yieldNum * 1000 : yieldNum)
      : parseInt(recipeYield || '1', 10);
    if (!outputYield || outputYield <= 0) {
      setErrorMessage('Please enter a valid batch output.');
      return;
    }

    const validItems = recipeItems
      .filter((i) => !(isFillingMode && i.kind === 'FILLING'))
      .filter((i) => i.componentProductId && parseFloat(i.quantity as any) > 0)
      .map((i) => {
        const comp =
          rawMaterials.find((r) => r.id === i.componentProductId) ||
          products.find((p) => p.id === i.componentProductId);
        const rawQty = parseFloat(i.quantity as any);
        const baseQty = convertToInventoryBaseQty(rawQty, i.unit || 'KG', comp?.unit);

        return {
          componentProductId: i.componentProductId,
          quantity: baseQty,
          notes: i.unit === 'KG' && comp && isGramUnit(comp.unit) ? `${rawQty} KG` : undefined
        };
      });

    if (validItems.length === 0) {
      setErrorMessage('Please add at least 1 raw material / component with a valid quantity.');
      return;
    }

    let createdFillingId: string | null = null;
    try {
      setSubmittingRecipe(true);
      setErrorMessage(null);

      let targetProductId = recipeProductId;
      if (isNewFilling) {
        // Create the filling's stock item (grams, internal only, never sold)
        const filling = await ProductService.create({
          sku: `FIL-${Date.now().toString(36).toUpperCase()}`,
          name: recipeName.trim(),
          category: 'Fillings',
          unit: 'g',
          unitPrice: 0,
          costPrice: 0,
          currentStock: 0,
          minStockAlert: 1000,
          isRawMaterial: true,
          isFilling: true
        });
        createdFillingId = filling.id;
        targetProductId = filling.id;
      } else if (isFillingMode && editingRecipe?.product && editingRecipe.product.name !== recipeName.trim()) {
        // Keep the filling's stock item name in step with its recipe name
        await ProductService.update(editingRecipe.productId, { name: recipeName.trim() });
      }

      if (editingRecipe) {
        await ManufacturingService.updateRecipe(editingRecipe.id, {
          name: recipeName.trim(),
          productId: targetProductId,
          outputYield,
          estimatedOverheadCost: computedRecipeOverhead,
          notes: recipeNotes.trim() || undefined,
          items: validItems
        });
        setSuccessMessage(`${isFillingMode ? 'Filling' : 'BOM Recipe'} "${recipeName.trim()}" updated successfully!`);
      } else {
        await ManufacturingService.createRecipe({
          name: recipeName.trim(),
          productId: targetProductId,
          outputYield,
          estimatedOverheadCost: computedRecipeOverhead,
          notes: recipeNotes.trim() || undefined,
          items: validItems
        });
        setSuccessMessage(`${isFillingMode ? 'Filling' : 'BOM Recipe'} "${recipeName.trim()}" created successfully!`);
      }
      createdFillingId = null;

      setIsRecipeModalOpen(false);
      setEditingRecipe(null);
      setRecipeName('');
      setRecipeProductId('');
      setRecipeYield('1');
      setRecipeOverhead('0');
      setRecipeNotes('');
      setRecipeItems([{ componentProductId: '', quantity: '', unit: 'KG' }]);
      await loadAllData();
    } catch (err: any) {
      // Don't leave an orphan filling stock item if its recipe failed to save
      if (createdFillingId) {
        await ProductService.delete(createdFillingId).catch(() => {});
      }
      setErrorMessage(err.response?.data?.error || err.message || 'Failed to save BOM recipe.');
    } finally {
      setSubmittingRecipe(false);
    }
  };

  // Delete Recipe
  const handleDeleteRecipe = async (id: string, name: string) => {
    if (!window.confirm(`Are you sure you want to delete the recipe "${name}"?`)) return;
    try {
      await ManufacturingService.deleteRecipe(id);
      setSuccessMessage(`Recipe "${name}" deleted.`);
      await loadAllData();
    } catch (err: any) {
      setErrorMessage(err.response?.data?.error || err.message || 'Failed to delete recipe.');
    }
  };

  // Selected recipe preview in Run Modal
  const activeRunRecipe = recipes.find(r => r.id === runRecipeId);
  const targetOutput = parseInt(runTargetQty || '0', 10);
  const multiplier = activeRunRecipe && activeRunRecipe.outputYield > 0
    ? targetOutput / activeRunRecipe.outputYield
    : 1;
  const recipeOverheadForRun = Math.round((activeRunRecipe?.estimatedOverheadCost || 0) * (multiplier > 0 ? multiplier : 0) * 100) / 100;

  // Each time the run window opens, start from the recipe's overhead again
  useEffect(() => {
    if (isRunModalOpen) setRunOverheadEdited(false);
  }, [isRunModalOpen]);

  // Fill the run overhead from the recipe (per batch x number of batches) until the user changes it
  useEffect(() => {
    if (!isRunModalOpen || runOverheadEdited) return;
    setRunOverheadMode('FIXED');
    setRunOverhead(String(recipeOverheadForRun));
  }, [isRunModalOpen, runOverheadEdited, recipeOverheadForRun]);

  // Estimated raw material cost for the active run
  const runRawMaterialCost = useMemo(() => {
    if (!activeRunRecipe) return 0;
    return activeRunRecipe.items.reduce((sum, item) => {
      const comp =
        item.componentProduct ||
        products.find((p) => p.id === item.componentProductId);
      const needed = item.quantity * multiplier;
      const rate = comp?.costPrice || 0;
      return sum + needed * rate;
    }, 0);
  }, [activeRunRecipe, multiplier, products]);

  const computedRunOverhead = useMemo(() => {
    const val = parseFloat(runOverhead || '0') || 0;
    if (runOverheadMode === 'PERCENT') {
      return (runRawMaterialCost * val) / 100;
    }
    return val;
  }, [runOverhead, runOverheadMode, runRawMaterialCost]);

  // Raw materials list (ingredients & packaging)
  const rawMaterials = products.filter(p => !p.isFilling && (Boolean(p.isRawMaterial) || p.category.toLowerCase().includes('raw') || p.category.toLowerCase().includes('pack')));
  // Bakery fillings (made from raw materials, used as recipe components)
  const fillings = products.filter(p => Boolean(p.isFilling));
  const fillingRecipes = recipes.filter(r => Boolean(r.product?.isFilling));
  const productRecipes = recipes.filter(r => !r.product?.isFilling);
  // Finished goods list (sellable products produced by manufacturing)
  const finishedGoods = products.filter(p => !p.isRawMaterial && !p.category.toLowerCase().includes('raw') && !p.category.toLowerCase().includes('pack'));

  // Estimated raw material cost for the recipe modal
  const recipeBatchMaterialCost = useMemo(() => {
    return recipeItems.reduce((sum, row) => {
      const comp =
        rawMaterials.find((r) => r.id === row.componentProductId) ||
        products.find((p) => p.id === row.componentProductId);
      const rawQty = parseFloat(row.quantity as any) || 0;
      const baseQty = convertToInventoryBaseQty(rawQty, row.unit || 'KG', comp?.unit);
      const rate = comp?.costPrice || 0;
      return sum + baseQty * rate;
    }, 0);
  }, [recipeItems, rawMaterials, products]);

  const computedRecipeOverhead = useMemo(() => {
    const val = parseFloat(recipeOverhead || '0') || 0;
    if (recipeOverheadMode === 'PERCENT') {
      return (recipeBatchMaterialCost * val) / 100;
    }
    return val;
  }, [recipeOverhead, recipeOverheadMode, recipeBatchMaterialCost]);

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-4 sm:space-y-6 overflow-y-auto h-full pb-24 md:pb-8">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 border-b border-slate-200/80 pb-4 sm:pb-6">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-blue-600 mb-1">
            <Factory className="w-4 h-4" />
            <span>Manufacturing & Production Hub</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#1D1D1F]">
            Production & BOM
          </h1>
          <p className="text-slate-500 text-xs sm:text-sm mt-0.5 sm:mt-1">
            Formulate Bill of Materials (BOM), produce finished goods, and auto-sync raw materials stock.
          </p>
        </div>

        <div className="flex items-center gap-2 sm:gap-2.5 flex-wrap">
          <button
            onClick={openCreateRecipeModal}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-white border border-slate-200/80 hover:bg-slate-50 active:scale-[0.98] text-slate-700 font-bold rounded-2xl shadow-2xs transition text-xs"
          >
            <Plus className="w-4 h-4 stroke-[2.5]" />
            New BOM Recipe
          </button>

          <button
            onClick={() => {
              if (recipes.length === 0) {
                alert('Please create a BOM Recipe first before running production.');
                openCreateRecipeModal();
                return;
              }
              setIsRunModalOpen(true);
            }}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-[#0071E3] hover:bg-blue-600 active:scale-[0.98] text-white font-bold rounded-2xl shadow-sm transition text-xs"
          >
            <PackageCheck className="w-4 h-4 stroke-[2.5]" />
            Run Production Batch
          </button>
        </div>
      </div>

      {/* Notifications */}
      {successMessage && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center justify-between text-emerald-800 text-xs sm:text-sm font-medium animate-fadeIn">
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4.5 h-4.5 text-emerald-600 shrink-0" />
            <span>{successMessage}</span>
          </div>
          <button onClick={() => setSuccessMessage(null)} className="p-1 text-emerald-700 hover:text-emerald-900">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-2xl flex items-center justify-between text-rose-800 text-xs sm:text-sm font-medium animate-fadeIn">
          <div className="flex items-center gap-2.5">
            <AlertCircle className="w-4.5 h-4.5 text-rose-600 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button onClick={() => setErrorMessage(null)} className="p-1 text-rose-700 hover:text-rose-900">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Minimal KPI Metric Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
            Completed Batches
          </span>
          <div className="text-xl sm:text-2xl font-bold font-mono text-slate-900">
            {summary?.totalBatchesCount || productionRuns.length}
          </div>
          <span className="text-[10px] font-medium text-slate-500 mt-1 block">Production runs executed</span>
        </div>

        <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
            Manufactured Output
          </span>
          <div className="text-xl sm:text-2xl font-bold font-mono text-emerald-600">
            {summary?.totalUnitsManufactured?.toLocaleString() || 0} Units
          </div>
          <span className="text-[10px] font-medium text-slate-500 mt-1 block">Added to warehouse inventory</span>
        </div>

        <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
            Active BOM Formulas
          </span>
          <div className="text-xl sm:text-2xl font-bold font-mono text-blue-600">
            {recipes.length} Recipes
          </div>
          <span className="text-[10px] font-medium text-slate-500 mt-1 block">Configured product recipes</span>
        </div>

        <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
          <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
            Total Production Spend
          </span>
          <div className="text-xl sm:text-2xl font-bold font-mono text-slate-900">
            {formatMoney(summary?.totalProductionCost || 0)}
          </div>
          <span className="text-[10px] font-medium text-slate-500 mt-1 block">Direct materials & overhead</span>
        </div>
      </div>

      {/* Clean Tab Navigator */}
      <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 p-1 bg-slate-100/80 rounded-2xl max-w-3xl border border-slate-200/60">
        <button
          type="button"
          onClick={() => setActiveTab('RUNS')}
          className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 whitespace-nowrap ${
            activeTab === 'RUNS'
              ? 'bg-white text-blue-600 shadow-2xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Layers className="w-3.5 h-3.5" />
          <span>Production Runs ({productionRuns.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('RECIPES')}
          className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 whitespace-nowrap ${
            activeTab === 'RECIPES'
              ? 'bg-white text-blue-600 shadow-2xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>BOM Recipes ({productRecipes.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('FILLINGS')}
          className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 whitespace-nowrap ${
            activeTab === 'FILLINGS'
              ? 'bg-white text-blue-600 shadow-2xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Croissant className="w-3.5 h-3.5" />
          <span>Fillings ({fillings.length})</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('MATERIALS')}
          className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 whitespace-nowrap ${
            activeTab === 'MATERIALS'
              ? 'bg-white text-blue-600 shadow-2xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Boxes className="w-3.5 h-3.5" />
          <span>Raw Materials</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('USAGE')}
          className={`flex-1 py-2 px-3 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 whitespace-nowrap ${
            activeTab === 'USAGE'
              ? 'bg-white text-blue-600 shadow-2xs'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          <Scale className="w-3.5 h-3.5" />
          <span>Produce Material Usage</span>
        </button>
      </div>

      {/* Tab 1: Production Runs List */}
      {activeTab === 'RUNS' && (
        <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900">
              Executed Production Batches
            </h2>
            <span className="text-xs font-mono text-slate-400">
              {productionRuns.length} runs recorded
            </span>
          </div>

          {loading ? (
            <div className="p-12 text-center text-xs text-slate-400">Loading production records...</div>
          ) : productionRuns.length === 0 ? (
            <div className="p-12 text-center space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-slate-100 text-slate-400 mx-auto flex items-center justify-center">
                <Factory className="w-6 h-6" />
              </div>
              <p className="text-xs text-slate-500 font-medium">No production runs executed yet.</p>
              <button
                onClick={() => {
                  if (recipes.length === 0) openCreateRecipeModal();
                  else setIsRunModalOpen(true);
                }}
                className="px-4 py-2 bg-[#0071E3] text-white text-xs font-bold rounded-xl shadow-xs"
              >
                {recipes.length === 0 ? 'Create First Recipe' : 'Run First Batch'}
              </button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50/70 border-b border-slate-100 text-[11px] font-bold uppercase text-slate-400 tracking-wider">
                  <tr>
                    <th className="py-3 px-5">Batch No</th>
                    <th className="py-3 px-4">Finished Product</th>
                    <th className="py-3 px-4">Output Qty</th>
                    <th className="py-3 px-4">Unit Cost</th>
                    <th className="py-3 px-4">Total Batch Cost</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-5 text-right">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium text-slate-700">
                  {productionRuns.map((run) => (
                    <tr key={run.id} className="hover:bg-slate-50/60 transition">
                      <td className="py-3.5 px-5 font-mono font-bold text-blue-700">
                        {run.batchNumber}
                      </td>
                      <td className="py-3.5 px-4 font-bold text-slate-900">
                        {run.recipe?.product?.name || 'Product'}
                        <span className="block text-[10px] font-mono text-slate-400">
                          Formula: {run.recipe?.name}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 font-mono font-bold text-emerald-600">
                        {run.actualQuantity > 0 ? run.actualQuantity : run.targetQuantity} {run.recipe?.product?.unit || 'Units'}
                      </td>
                      <td className="py-3.5 px-4 font-mono text-slate-600">
                        {formatMoney(run.unitCost)}
                      </td>
                      <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                        {formatMoney(run.totalProductionCost)}
                      </td>
                      <td className="py-3.5 px-4">
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                            run.status === 'COMPLETED'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/60'
                              : 'bg-blue-50 text-blue-700 border border-blue-200/60'
                          }`}
                        >
                          {run.status}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-slate-400 text-[11px]">
                        {new Date(run.createdAt).toLocaleDateString('en-US', {
                          month: 'short',
                          day: 'numeric',
                          year: 'numeric'
                        })}
                      </td>
                      <td className="py-3.5 px-5 text-right">
                        <button
                          onClick={() => setSelectedRunDetail(run)}
                          className="px-2.5 py-1 text-slate-600 hover:text-blue-600 hover:bg-blue-50 font-semibold rounded-lg text-xs transition"
                        >
                          View / Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Tab 2: BOM Recipes */}
      {activeTab === 'RECIPES' && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
          {productRecipes.map((recipe) => (
            <div
              key={recipe.id}
              className="bg-white border border-slate-200/80 rounded-3xl p-5 shadow-2xs hover:shadow-sm transition flex flex-col justify-between"
            >
              <div>
                <div className="flex items-start justify-between mb-2.5">
                  <span className="font-mono text-xs font-bold px-2 py-0.5 bg-blue-50 text-blue-700 border border-blue-200/60 rounded-lg">
                    {recipe.code}
                  </span>
                  <span className="text-[11px] font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-lg">
                    Yield: {recipe.outputYield} {recipe.product?.unit || 'Units'}
                  </span>
                </div>

                <h3 className="text-base font-bold text-slate-900 leading-snug">{recipe.name}</h3>
                <p className="text-xs text-blue-600 font-medium mt-0.5">
                  Finished Good: {recipe.product?.name}
                </p>

                {recipe.notes && (
                  <p className="text-[11px] text-slate-400 italic mt-1.5 line-clamp-2">
                    {recipe.notes}
                  </p>
                )}

                {/* Ingredients & Raw Materials Breakdown */}
                <div className="mt-4 pt-3 border-t border-slate-100 space-y-1.5">
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                      {recipeDisplayMode[recipe.id] === 'UNIT'
                        ? 'Formula Per 1 Finished Pc:'
                        : `Batch Components (${recipe.outputYield} ${recipe.product?.unit || 'Units'}):`}
                    </span>
                    <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/60">
                      <button
                        type="button"
                        onClick={() =>
                          setRecipeDisplayMode((prev) => ({ ...prev, [recipe.id]: 'BATCH' }))
                        }
                        className={`text-[9px] font-bold px-1.5 py-0.5 rounded-md transition ${
                          recipeDisplayMode[recipe.id] !== 'UNIT'
                            ? 'bg-white text-blue-700 shadow-2xs font-extrabold'
                            : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        Batch
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setRecipeDisplayMode((prev) => ({ ...prev, [recipe.id]: 'UNIT' }))
                        }
                        className={`text-[9px] font-bold px-1.5 py-0.5 rounded-md transition ${
                          recipeDisplayMode[recipe.id] === 'UNIT'
                            ? 'bg-white text-blue-700 shadow-2xs font-extrabold'
                            : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        Per 1 Pc
                      </button>
                    </div>
                  </div>

                  <div className="space-y-1 max-h-40 overflow-y-auto pr-1">
                    {recipe.items.map((item) => {
                      const isPerUnit = recipeDisplayMode[recipe.id] === 'UNIT';
                      const displayQty = isPerUnit
                        ? (item.quantity || 0) / (recipe.outputYield || 1)
                        : item.quantity;
                      const itemRate = item.componentProduct?.costPrice || 0;
                      const lineCost = displayQty * itemRate;

                      return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between text-xs py-1 px-2 rounded-lg bg-slate-50 border border-slate-100/80"
                        >
                          <div className="flex flex-col min-w-0 pr-2">
                            <span className="font-medium text-slate-700 truncate max-w-[150px] flex items-center gap-1">
                              {item.componentProduct?.isFilling && (
                                <span className="px-1 py-0.2 rounded bg-amber-100 text-amber-800 text-[9px] font-bold uppercase shrink-0">Filling</span>
                              )}
                              <span className="truncate">{item.componentProduct?.name || 'Raw Material'}</span>
                            </span>
                            {isPerUnit && itemRate > 0 && (
                              <span className="text-[9px] text-slate-400">
                                {formatMoney(itemRate)} / {item.componentProduct?.unit || 'KG'}
                              </span>
                            )}
                          </div>
                          <div className="text-right shrink-0">
                            <span className="font-mono font-bold text-slate-900 block">
                              {formatIngredientQty(displayQty, item.componentProduct?.unit)}
                            </span>
                            {isPerUnit && lineCost > 0 && (
                              <span className="text-[10px] font-mono text-emerald-600 block">
                                {formatMoney(lineCost)}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Recipe Card Footer */}
              <div className="mt-5 pt-3.5 border-t border-slate-100 flex items-center justify-between">
                <div>
                  <span className="text-[10px] text-slate-400 font-bold block uppercase">
                    {recipeDisplayMode[recipe.id] === 'UNIT'
                      ? 'Material Cost / Pc'
                      : 'Est. Overhead'}
                  </span>
                  <span className="text-xs font-mono font-bold text-slate-800">
                    {recipeDisplayMode[recipe.id] === 'UNIT'
                      ? formatMoney(
                          recipe.items.reduce((sum, item) => {
                            const unitQty = (item.quantity || 0) / (recipe.outputYield || 1);
                            const rate = item.componentProduct?.costPrice || 0;
                            return sum + unitQty * rate;
                          }, 0)
                        )
                      : formatMoney(recipe.estimatedOverheadCost || 0)}
                  </span>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => {
                      setSelectedProduceId(recipe.productId || recipe.id);
                      setActiveTab('USAGE');
                    }}
                    className="p-1.5 text-slate-400 hover:text-blue-600 rounded-lg hover:bg-slate-100 transition"
                    title="View Material Usage Analytics"
                  >
                    <Scale className="w-3.5 h-3.5" />
                  </button>

                  <button
                    onClick={() => openEditRecipeModal(recipe)}
                    className="p-1.5 text-slate-400 hover:text-amber-600 rounded-lg hover:bg-slate-100 transition"
                    title="Edit Recipe"
                  >
                    <Pencil className="w-3.5 h-3.5" />
                  </button>

                  <button
                    onClick={() => handleDeleteRecipe(recipe.id, recipe.name)}
                    className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg hover:bg-slate-100 transition"
                    title="Delete Recipe"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>

                  <button
                    onClick={() => openRunModalWithRecipe(recipe.id)}
                    className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white rounded-xl text-xs font-bold flex items-center gap-1 shadow-2xs transition"
                  >
                    <PackageCheck className="w-3.5 h-3.5" />
                    <span>Produce</span>
                  </button>
                </div>
              </div>
            </div>
          ))}

          {productRecipes.length === 0 && (
            <div className="col-span-full py-16 text-center bg-white rounded-3xl border border-slate-200/80 p-8 space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-blue-50 text-blue-600 mx-auto flex items-center justify-center">
                <Sparkles className="w-6 h-6" />
              </div>
              <h3 className="text-sm font-bold text-slate-900">No BOM Recipes Defined</h3>
              <p className="text-xs text-slate-500 max-w-sm mx-auto">
                Create a Bill of Materials formula specifying which raw materials produce your finished goods.
              </p>
              <button
                onClick={openCreateRecipeModal}
                className="px-4 py-2 bg-[#0071E3] text-white text-xs font-bold rounded-xl shadow-xs"
              >
                Create First BOM Recipe
              </button>
            </div>
          )}
        </div>
      )}

      {/* Tab: Bakery Fillings (made from raw materials, used in BOM recipes) */}
      {activeTab === 'FILLINGS' && (
        <div className="space-y-4">
          <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs px-5 py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Croissant className="w-4 h-4 text-amber-600" />
                Bun Fillings
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Make fillings from raw materials, then add them to BOM recipes. Filling stock is kept in grams.
              </p>
            </div>
            <button
              type="button"
              onClick={() => openCreateRecipeModal('FILLING')}
              className="px-3.5 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs transition self-start sm:self-auto"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Filling</span>
            </button>
          </div>

          {fillings.length === 0 ? (
            <div className="py-16 text-center bg-white rounded-3xl border border-slate-200/80 p-8 space-y-3">
              <div className="w-12 h-12 rounded-2xl bg-amber-50 text-amber-600 mx-auto flex items-center justify-center">
                <Croissant className="w-6 h-6" />
              </div>
              <h3 className="text-sm font-bold text-slate-900">No Fillings Yet</h3>
              <p className="text-xs text-slate-500 max-w-sm mx-auto">
                Create a filling (e.g. Coconut, Fish, Chocolate) from your raw materials. You can then make filling batches and use them in bun recipes.
              </p>
              <button
                onClick={() => openCreateRecipeModal('FILLING')}
                className="px-4 py-2 bg-amber-600 text-white text-xs font-bold rounded-xl shadow-xs"
              >
                Create First Filling
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
              {fillings.map((filling) => {
                const fRecipe = fillingRecipes.find((r) => r.productId === filling.id);
                const usedIn = productRecipes.filter((r) => r.items.some((it) => it.componentProductId === filling.id));
                const isGram = isGramUnit(filling.unit);
                const lowStock = filling.currentStock <= (filling.minStockAlert || 0);
                return (
                  <div
                    key={filling.id}
                    className="bg-white border border-slate-200/80 rounded-3xl p-5 shadow-2xs hover:shadow-sm transition flex flex-col justify-between"
                  >
                    <div>
                      <div className="flex items-start justify-between mb-2.5 gap-2">
                        <span className="font-mono text-xs font-bold px-2 py-0.5 bg-amber-50 text-amber-800 border border-amber-200/60 rounded-lg">
                          {filling.sku}
                        </span>
                        {fRecipe && (
                          <span className="text-[11px] font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-lg">
                            Batch: {formatIngredientQty(fRecipe.outputYield, filling.unit)}
                          </span>
                        )}
                      </div>

                      <h3 className="text-base font-bold text-slate-900 leading-snug">{filling.name}</h3>

                      <div className="grid grid-cols-2 gap-2 mt-3">
                        <div className={`p-2.5 rounded-xl border ${lowStock ? 'bg-rose-50 border-rose-200' : 'bg-slate-50 border-slate-200/70'}`}>
                          <span className="text-[10px] text-slate-500 font-bold uppercase block">In Stock</span>
                          <span className={`font-mono font-bold text-sm ${lowStock ? 'text-rose-700' : 'text-slate-900'}`}>
                            {formatIngredientQty(filling.currentStock, filling.unit)}
                          </span>
                        </div>
                        <div className="p-2.5 rounded-xl border bg-slate-50 border-slate-200/70">
                          <span className="text-[10px] text-slate-500 font-bold uppercase block">Cost / {isGram ? 'KG' : filling.unit}</span>
                          <span className="font-mono font-bold text-sm text-slate-900">
                            {formatMoney((filling.costPrice || 0) * (isGram ? 1000 : 1))}
                          </span>
                        </div>
                      </div>

                      <div className="mt-4 pt-3 border-t border-slate-100 space-y-1.5">
                        <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                          {fRecipe ? `Raw materials per batch (${formatIngredientQty(fRecipe.outputYield, filling.unit)}):` : 'No recipe defined'}
                        </span>
                        {fRecipe ? (
                          <div className="space-y-1 max-h-40 overflow-y-auto pr-1">
                            {fRecipe.items.map((item) => (
                              <div
                                key={item.id}
                                className="flex items-center justify-between text-xs py-1 px-2 rounded-lg bg-slate-50 border border-slate-100/80"
                              >
                                <span className="font-medium text-slate-700 truncate max-w-[160px]">
                                  {item.componentProduct?.name || 'Raw Material'}
                                </span>
                                <span className="font-mono font-bold text-slate-900">
                                  {formatIngredientQty(item.quantity, item.componentProduct?.unit)}
                                </span>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <p className="text-[11px] text-slate-400">Add a recipe to make batches of this filling.</p>
                        )}
                      </div>

                      <p className="text-[11px] text-slate-500 mt-3">
                        {usedIn.length > 0
                          ? <>Used in: <strong className="text-slate-700">{usedIn.map((r) => r.name).join(', ')}</strong></>
                          : 'Not used in any BOM recipe yet.'}
                      </p>
                    </div>

                    <div className="mt-5 pt-3.5 border-t border-slate-100 flex items-center justify-end gap-1.5">
                      {fRecipe && (
                        <>
                          <button
                            onClick={() => openEditRecipeModal(fRecipe)}
                            className="p-1.5 text-slate-400 hover:text-amber-600 rounded-lg hover:bg-slate-100 transition"
                            title="Edit Filling Recipe"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => handleDeleteRecipe(fRecipe.id, fRecipe.name)}
                            className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg hover:bg-slate-100 transition"
                            title="Delete Filling Recipe"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => openRunModalWithRecipe(fRecipe.id)}
                            className="px-3.5 py-1.5 bg-amber-600 hover:bg-amber-700 active:scale-[0.98] text-white rounded-xl text-xs font-bold flex items-center gap-1 shadow-2xs transition"
                          >
                            <PackageCheck className="w-3.5 h-3.5" />
                            <span>Make Batch</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Raw Materials Inventory */}
      {activeTab === 'MATERIALS' && (
        <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-slate-900">
                Raw Materials & Ingredients Stock
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Central warehouse stock of components consumed in manufacturing recipes (no selling price required).
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-mono font-bold text-slate-500 bg-slate-100 px-2.5 py-1.5 rounded-xl">
                {rawMaterials.length} Items
              </span>
              <button
                type="button"
                onClick={() => {
                  setEditingRawMaterial(null);
                  setIsRawMaterialModalOpen(true);
                }}
                className="px-3.5 py-1.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs transition"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Raw Material</span>
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50/70 border-b border-slate-100 text-[11px] font-bold uppercase text-slate-400 tracking-wider">
                <tr>
                  <th className="py-3 px-5">SKU</th>
                  <th className="py-3 px-4">Component Name</th>
                  <th className="py-3 px-4">Category</th>
                  <th className="py-3 px-4">Unit Cost Price</th>
                  <th className="py-3 px-4">Stock on Hand</th>
                  <th className="py-3 px-4">Inventory Value</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-medium text-slate-700">
                {rawMaterials.map((prod) => {
                  const isLow = prod.currentStock <= prod.minStockAlert;
                  return (
                    <tr key={prod.id} className="hover:bg-slate-50/60 transition">
                      <td className="py-3 px-5 font-mono text-slate-400 font-bold">{prod.sku}</td>
                      <td className="py-3 px-4 font-bold text-slate-900">{prod.name}</td>
                      <td className="py-3 px-4">
                        <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px]">
                          {prod.category}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono font-semibold text-purple-700">
                        {formatMoney(prod.costPrice)}
                        <span className="text-[10px] text-slate-400 block font-normal font-sans">
                          per {prod.unit}
                          {isGramUnit(prod.unit) && (
                            <span className="text-purple-600 block font-semibold">
                              ({formatMoney(prod.costPrice * 1000)} / KG)
                            </span>
                          )}
                        </span>
                      </td>
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">
                        {prod.currentStock.toLocaleString()} {prod.unit}
                        {isGramUnit(prod.unit) && prod.currentStock >= 1000 && (
                          <span className="text-[10px] text-purple-700 block font-semibold">
                            (= {(prod.currentStock / 1000).toFixed(2)} KG)
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-4 font-mono font-bold text-emerald-600">
                        {formatMoney(prod.currentStock * prod.costPrice)}
                      </td>
                      <td className="py-3 px-4">
                        {isLow ? (
                          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200/60">
                            Low (Min {prod.minStockAlert})
                          </span>
                        ) : (
                          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700">
                            Sufficient
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-5 text-right">
                        <button
                          onClick={() => {
                            setEditingRawMaterial(prod);
                            setIsRawMaterialModalOpen(true);
                          }}
                          className="p-1.5 text-slate-400 hover:text-blue-600 rounded-lg hover:bg-slate-100 transition inline-flex items-center gap-1 text-[11px] font-semibold"
                          title="Edit Raw Material"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                          <span>Edit</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}

                {rawMaterials.length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-14 text-center text-xs text-slate-400 space-y-3">
                      <div className="w-10 h-10 rounded-2xl bg-purple-50 text-purple-600 mx-auto flex items-center justify-center">
                        <Layers className="w-5 h-5" />
                      </div>
                      <div>
                        <p className="font-semibold text-slate-700">No Raw Materials Recorded Yet</p>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          Add ingredients or packaging materials without needing a selling price.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingRawMaterial(null);
                          setIsRawMaterialModalOpen(true);
                        }}
                        className="px-3.5 py-1.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 shadow-2xs transition"
                      >
                        <Plus className="w-3.5 h-3.5" />
                        <span>Add First Raw Material</span>
                      </button>
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Tab 4: Produce Material Usage Analysis */}
      {activeTab === 'USAGE' && (
        <div className="space-y-6">
          {/* Controls Bar: Finished Produce Selector & Period Filter */}
          <div className="bg-white border border-slate-200/80 p-4 rounded-3xl shadow-2xs flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 flex-1">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-700 shrink-0">
                <Scale className="w-4 h-4 text-blue-600" />
                <span>Finished Produce:</span>
              </div>
              <select
                value={selectedProduceId}
                onChange={(e) => setSelectedProduceId(e.target.value)}
                className="flex-1 max-w-md px-3.5 py-2 bg-slate-50 border border-slate-200/80 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition"
              >
                <option value="ALL">All Finished Produces (Consolidated Summary)</option>
                {recipes.map((r) => {
                  const prod = r.product || products.find((p) => p.id === r.productId);
                  return (
                    <option key={r.id} value={r.productId || r.id}>
                      {prod?.name || r.name} ({r.code} - Yield: {r.outputYield}{' '}
                      {prod?.unit || 'Units'})
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto">
              {/* Period Filter */}
              <div className="flex items-center bg-slate-100 p-0.5 rounded-xl border border-slate-200/60">
                {(
                  [
                    { key: 'ALL', label: 'All Time' },
                    { key: 'TODAY', label: 'Today' },
                    { key: '7D', label: 'Last 7 Days' },
                    { key: '30D', label: 'Last 30 Days' }
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setUsagePeriod(tab.key)}
                    className={`text-xs font-bold px-3 py-1.5 rounded-lg transition ${
                      usagePeriod === tab.key
                        ? 'bg-white text-blue-600 shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <button
                type="button"
                onClick={() => window.print()}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold flex items-center gap-1.5 transition border border-slate-200/80"
                title="Print Usage Report"
              >
                <Printer className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Print</span>
              </button>
            </div>
          </div>

          {/* VIEW A: Single Produce Deep-Dive View */}
          {currentProduceStat ? (
            <div className="space-y-6">
              {/* Produce Header Banner */}
              <div className="bg-gradient-to-r from-blue-900 to-indigo-900 text-white rounded-3xl p-5 sm:p-6 shadow-md flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                <div className="flex items-center gap-3.5">
                  <div className="w-12 h-12 rounded-2xl bg-white/10 backdrop-blur-md border border-white/20 flex items-center justify-center text-white shrink-0">
                    <Factory className="w-6 h-6 text-blue-200" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="px-2 py-0.5 rounded-md bg-blue-500/30 text-blue-200 font-mono text-[11px] font-bold border border-blue-400/30">
                        {currentProduceStat.recipeCode}
                      </span>
                      {currentProduceStat.productSku && (
                        <span className="text-xs font-mono text-slate-300">
                          SKU: {currentProduceStat.productSku}
                        </span>
                      )}
                    </div>
                    <h2 className="text-xl font-bold mt-1 text-white">
                      {currentProduceStat.productName}
                    </h2>
                    <p className="text-xs text-blue-200 mt-0.5">
                      Standard Batch Yield: {currentProduceStat.recipeYield}{' '}
                      {currentProduceStat.productUnit} | Formula:{' '}
                      {currentProduceStat.ingredients.length} Raw Materials
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-3 bg-white/10 backdrop-blur-md px-4 py-3 rounded-2xl border border-white/10 text-right">
                  <div>
                    <span className="text-[10px] text-blue-200 uppercase font-bold tracking-wider block">
                      Standard Material Cost
                    </span>
                    <span className="text-lg font-mono font-bold text-white">
                      {formatMoney(currentProduceStat.totalMaterialCostStandard)}
                    </span>
                    <span className="text-[10px] text-blue-300 block">
                      per 1 {currentProduceStat.productUnit}
                    </span>
                  </div>
                </div>
              </div>

              {/* 4 Hero KPI Cards for this produce */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Total Produced ({usagePeriod === 'ALL' ? 'All Time' : usagePeriod})
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-emerald-600">
                    {currentProduceStat.totalUnitsProduced.toLocaleString()}{' '}
                    <span className="text-xs font-medium text-slate-500">
                      {currentProduceStat.productUnit}
                    </span>
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    Across {currentProduceStat.totalBatches} completed batches
                  </span>
                </div>

                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Batches Executed
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-blue-600">
                    {currentProduceStat.totalBatches} Runs
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    Completed production orders
                  </span>
                </div>

                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Total Material Spend
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-slate-900">
                    {formatMoney(currentProduceStat.totalPeriodSpend)}
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    Direct ingredients consumed
                  </span>
                </div>

                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Avg Material Cost / Unit
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-purple-700">
                    {formatMoney(
                      currentProduceStat.totalUnitsProduced > 0
                        ? currentProduceStat.totalPeriodSpend /
                            currentProduceStat.totalUnitsProduced
                        : currentProduceStat.totalMaterialCostStandard
                    )}
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    Standard:{' '}
                    {formatMoney(currentProduceStat.totalMaterialCostStandard)} /{' '}
                    {currentProduceStat.productUnit}
                  </span>
                </div>
              </div>

              {/* Itemized Raw Material Consumption Breakdown Table */}
              <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">
                      Raw Materials Consumed for {currentProduceStat.productName}
                    </h3>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Exact ingredients required per unit and total consumed in the selected period
                    </p>
                  </div>
                  <span className="text-xs font-mono font-bold text-blue-600 bg-blue-50 px-2.5 py-1 rounded-xl">
                    {currentProduceStat.ingredients.length} Ingredients
                  </span>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50/80 border-b border-slate-100 text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                      <tr>
                        <th className="py-3 px-5">Raw Material</th>
                        <th className="py-3 px-4">Formula (Per 1 {currentProduceStat.productUnit})</th>
                        <th className="py-3 px-4">Current Stock</th>
                        <th className="py-3 px-4">Material Rate</th>
                        <th className="py-3 px-4">Cost / 1 {currentProduceStat.productUnit}</th>
                        <th className="py-3 px-4">Total Consumed ({usagePeriod})</th>
                        <th className="py-3 px-4">Total Cost ({usagePeriod})</th>
                        <th className="py-3 px-5 text-right">% Share of Formula</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-medium text-slate-700">
                      {currentProduceStat.ingredients.map((ing) => {
                        const sharePercent =
                          currentProduceStat.totalMaterialCostStandard > 0
                            ? (ing.costPerProduce /
                                currentProduceStat.totalMaterialCostStandard) *
                              100
                            : 0;

                        return (
                          <tr key={ing.itemId} className="hover:bg-slate-50/60 transition">
                            <td className="py-3.5 px-5">
                              <div className="font-bold text-slate-900">{ing.componentName}</div>
                              {ing.componentSku && (
                                <span className="font-mono text-[10px] text-slate-400">
                                  {ing.componentSku}
                                </span>
                              )}
                            </td>

                            {/* Formula Per 1 finished unit */}
                            <td className="py-3.5 px-4 font-mono font-bold text-blue-700">
                              {formatIngredientQty(ing.unitQty, ing.unit)}
                            </td>

                            {/* Current inventory stock */}
                            <td className="py-3.5 px-4 font-mono text-slate-700">
                              {ing.currentStock.toLocaleString()} {ing.unit}
                              {isGramUnit(ing.unit) && ing.currentStock >= 1000 && (
                                <span className="text-[10px] text-slate-400 block font-sans">
                                  (= {(ing.currentStock / 1000).toFixed(2)} KG)
                                </span>
                              )}
                            </td>

                            {/* Material Rate */}
                            <td className="py-3.5 px-4 font-mono text-slate-600">
                              {formatMoney(ing.rate)} / {ing.unit}
                              {isGramUnit(ing.unit) && (
                                <span className="text-[10px] text-purple-600 block">
                                  ({formatMoney(ing.rate * 1000)} / KG)
                                </span>
                              )}
                            </td>

                            {/* Cost per single produce */}
                            <td className="py-3.5 px-4 font-mono font-bold text-emerald-600">
                              {formatMoney(ing.costPerProduce)}
                            </td>

                            {/* Total consumed in period */}
                            <td className="py-3.5 px-4">
                              <span className="font-mono font-bold text-slate-900">
                                {formatIngredientQty(ing.totalConsumed, ing.unit)}
                              </span>
                              {isGramUnit(ing.unit) && ing.totalConsumed >= 1000 && (
                                <span className="text-[10px] font-mono text-purple-700 block font-semibold">
                                  (= {(ing.totalConsumed / 1000).toFixed(2)} KG)
                                </span>
                              )}
                            </td>

                            {/* Total cost in period */}
                            <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                              {formatMoney(ing.totalCost)}
                            </td>

                            {/* Share of formula */}
                            <td className="py-3.5 px-5 text-right">
                              <div className="flex items-center justify-end gap-2">
                                <span className="font-mono font-bold text-[11px] text-slate-600">
                                  {sharePercent.toFixed(1)}%
                                </span>
                                <div className="w-16 h-1.5 bg-slate-100 rounded-full overflow-hidden">
                                  <div
                                    className="h-full bg-blue-600 rounded-full"
                                    style={{ width: `${Math.min(100, Math.max(0, sharePercent))}%` }}
                                  />
                                </div>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot className="bg-slate-50/90 font-bold border-t border-slate-200">
                      <tr>
                        <td className="py-3 px-5 text-slate-900" colSpan={4}>
                          Total Standard Raw Material Cost Per 1 {currentProduceStat.productUnit}
                        </td>
                        <td className="py-3 px-4 font-mono text-emerald-700 text-sm">
                          {formatMoney(currentProduceStat.totalMaterialCostStandard)}
                        </td>
                        <td className="py-3 px-4 text-slate-500 font-sans text-[11px]">
                          Period Total ({usagePeriod}):
                        </td>
                        <td className="py-3 px-4 font-mono text-slate-900 text-sm">
                          {formatMoney(currentProduceStat.totalPeriodSpend)}
                        </td>
                        <td className="py-3 px-5 text-right font-mono text-slate-500">100.0%</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>

              {/* Batches Log for This Produce */}
              <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-900">
                    Completed Batches for {currentProduceStat.productName} ({currentProduceStat.runs.length})
                  </h3>
                  <span className="text-xs text-slate-400">
                    Period: {usagePeriod === 'ALL' ? 'All Time' : usagePeriod}
                  </span>
                </div>

                {currentProduceStat.runs.length > 0 ? (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="bg-slate-50/80 border-b border-slate-100 text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                        <tr>
                          <th className="py-3 px-5">Batch #</th>
                          <th className="py-3 px-4">Date</th>
                          <th className="py-3 px-4">Line / Produced By</th>
                          <th className="py-3 px-4">Manufactured Qty</th>
                          <th className="py-3 px-4">Total Material Cost</th>
                          <th className="py-3 px-4">Unit Cost</th>
                          <th className="py-3 px-5 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 font-medium text-slate-700">
                        {currentProduceStat.runs.map((r) => (
                          <tr key={r.id} className="hover:bg-slate-50/60 transition">
                            <td className="py-3 px-5 font-mono font-bold text-blue-600">
                              {r.batchNumber}
                            </td>
                            <td className="py-3 px-4 text-slate-500">
                              {new Date(r.createdAt).toLocaleDateString('en-US', {
                                month: 'short',
                                day: 'numeric',
                                year: 'numeric'
                              })}
                            </td>
                            <td className="py-3 px-4 text-slate-700">
                              {r.producedBy || 'Line 1'}
                            </td>
                            <td className="py-3 px-4 font-mono font-bold text-emerald-600">
                              {(r.actualQuantity || r.targetQuantity).toLocaleString()}{' '}
                              {currentProduceStat.productUnit}
                            </td>
                            <td className="py-3 px-4 font-mono font-bold text-slate-900">
                              {formatMoney(r.totalRawMaterialCost || 0)}
                            </td>
                            <td className="py-3 px-4 font-mono font-semibold text-purple-700">
                              {formatMoney(r.unitCost || 0)}
                            </td>
                            <td className="py-3 px-5 text-right">
                              <button
                                type="button"
                                onClick={() => setSelectedRunDetail(r)}
                                className="px-2.5 py-1 text-blue-600 hover:bg-blue-50 rounded-lg font-semibold transition"
                              >
                                View BOM
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="py-10 text-center text-xs text-slate-400">
                    No production runs completed for this produce during the selected period.
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* VIEW B: Consolidated Matrix Summary Across ALL Finished Goods */
            <div className="space-y-6">
              {/* Consolidated Metrics */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Formulated Produces
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-blue-600">
                    {produceUsageStats.length} Items
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    With active BOM recipes
                  </span>
                </div>

                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Total Units Manufactured
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-emerald-600">
                    {produceUsageStats
                      .reduce((s, p) => s + p.totalUnitsProduced, 0)
                      .toLocaleString()}{' '}
                    Units
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    In selected period ({usagePeriod})
                  </span>
                </div>

                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Total Batches Run
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-indigo-600">
                    {produceUsageStats.reduce((s, p) => s + p.totalBatches, 0)} Batches
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    Completed production orders
                  </span>
                </div>

                <div className="bg-white border border-slate-200/80 p-4 sm:p-5 rounded-3xl shadow-2xs">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-1">
                    Total Raw Material Spend
                  </span>
                  <div className="text-xl sm:text-2xl font-bold font-mono text-slate-900">
                    {formatMoney(
                      produceUsageStats.reduce((s, p) => s + p.totalPeriodSpend, 0)
                    )}
                  </div>
                  <span className="text-[10px] font-medium text-slate-400 mt-1 block">
                    Ingredients consumed in period
                  </span>
                </div>
              </div>

              {/* Consolidated Matrix Table */}
              <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">
                      Finished Produces & Raw Material Consumption Summary
                    </h3>
                    <p className="text-xs text-slate-400 mt-0.5">
                      Click any produce to drill down into the exact ingredient amounts and batch history
                    </p>
                  </div>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50/80 border-b border-slate-100 text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                      <tr>
                        <th className="py-3 px-5">Produce (Finished Good)</th>
                        <th className="py-3 px-4">BOM Formula</th>
                        <th className="py-3 px-4">Key Raw Materials</th>
                        <th className="py-3 px-4">Standard Mat. Cost / Pc</th>
                        <th className="py-3 px-4">Manufactured ({usagePeriod})</th>
                        <th className="py-3 px-4">Batches</th>
                        <th className="py-3 px-4">Total Material Spend</th>
                        <th className="py-3 px-5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-medium text-slate-700">
                      {produceUsageStats.map((item) => (
                        <tr
                          key={item.recipeId}
                          onClick={() => setSelectedProduceId(item.productId || item.recipeId)}
                          className="hover:bg-blue-50/40 cursor-pointer transition"
                        >
                          <td className="py-3.5 px-5">
                            <div className="font-bold text-slate-900">{item.productName}</div>
                            <span className="font-mono text-[10px] text-slate-400">
                              {item.productSku || item.recipeCode}
                            </span>
                          </td>

                          <td className="py-3.5 px-4">
                            <span className="px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 font-mono text-[11px] font-bold border border-blue-200/60 block w-fit">
                              Yield: {item.recipeYield} {item.productUnit}
                            </span>
                            <span className="text-[10px] text-slate-400 block mt-0.5">
                              {item.ingredients.length} Ingredients
                            </span>
                          </td>

                          {/* Key Ingredients tags */}
                          <td className="py-3.5 px-4 max-w-xs">
                            <div className="flex flex-wrap gap-1">
                              {item.ingredients.slice(0, 3).map((ing) => (
                                <span
                                  key={ing.itemId}
                                  className="px-1.5 py-0.5 bg-slate-100 text-slate-600 rounded text-[10px] truncate max-w-[110px]"
                                >
                                  {ing.componentName}: {formatIngredientQty(ing.unitQty, ing.unit)}
                                </span>
                              ))}
                              {item.ingredients.length > 3 && (
                                <span className="px-1.5 py-0.5 bg-slate-100 text-slate-400 rounded text-[10px]">
                                  +{item.ingredients.length - 3} more
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Standard Raw Material Cost Per Produce */}
                          <td className="py-3.5 px-4 font-mono font-bold text-emerald-600">
                            {formatMoney(item.totalMaterialCostStandard)}
                            <span className="text-[10px] text-slate-400 block font-normal font-sans">
                              per {item.productUnit}
                            </span>
                          </td>

                          {/* Manufactured units */}
                          <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                            {item.totalUnitsProduced.toLocaleString()} {item.productUnit}
                          </td>

                          {/* Batches */}
                          <td className="py-3.5 px-4 font-mono text-slate-600">
                            {item.totalBatches} runs
                          </td>

                          {/* Total Spend */}
                          <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                            {formatMoney(item.totalPeriodSpend)}
                          </td>

                          {/* Action */}
                          <td className="py-3.5 px-5 text-right">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setSelectedProduceId(item.productId || item.recipeId);
                              }}
                              className="px-3 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-xl text-xs font-bold inline-flex items-center gap-1 transition"
                            >
                              <span>Inspect</span>
                              <ChevronRight className="w-3.5 h-3.5" />
                            </button>
                          </td>
                        </tr>
                      ))}

                      {produceUsageStats.length === 0 && (
                        <tr>
                          <td colSpan={8} className="py-14 text-center text-xs text-slate-400">
                            No BOM recipes configured yet. Create BOM formulas to track raw material usage per produce.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Modal 1: Run Production Batch */}
      {isRunModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-fadeIn">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col max-h-[92vh]">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                  <Factory className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-sm sm:text-base font-bold text-slate-900">Run Production Batch</h2>
                  <p className="text-xs text-slate-500">Manufactures finished goods & deducts raw materials.</p>
                </div>
              </div>
              <button
                onClick={() => setIsRunModalOpen(false)}
                className="w-8 h-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleExecuteRun} className="p-5 space-y-4 overflow-y-auto flex-1">
              {/* Recipe Selector */}
              <div>
                <label className="text-xs font-bold text-slate-700 block mb-1.5">
                  Select BOM Recipe *
                </label>
                <select
                  value={runRecipeId}
                  onChange={(e) => setRunRecipeId(e.target.value)}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                >
                  {productRecipes.length > 0 && (
                    <optgroup label="Products">
                      {productRecipes.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name} ({r.code}) • Produces {r.product?.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {fillingRecipes.length > 0 && (
                    <optgroup label="Fillings">
                      {fillingRecipes.map((r) => (
                        <option key={r.id} value={r.id}>
                          Filling: {r.name} ({r.code})
                        </option>
                      ))}
                    </optgroup>
                  )}
                </select>
              </div>

              {/* Output Target Quantity */}
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1.5">
                    {activeRunRecipe?.product?.isFilling ? 'Filling to Make (grams) *' : 'Target Finished Units *'}
                  </label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={runTargetQty}
                    onChange={(e) => setRunTargetQty(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2 text-sm font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    {activeRunRecipe?.product?.isFilling
                      ? `= ${formatIngredientQty(targetOutput || 0, activeRunRecipe.product.unit)}`
                      : `Unit: ${activeRunRecipe?.product?.unit || 'Units'}`}
                  </span>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-bold text-slate-700">
                      Overhead Cost
                    </label>
                    <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/60">
                      <button
                        type="button"
                        onClick={() => { setRunOverheadEdited(true); setRunOverheadMode('FIXED'); }}
                        className={`text-[9px] font-bold px-1.5 py-0.5 rounded-md transition ${
                          runOverheadMode === 'FIXED'
                            ? 'bg-white text-blue-700 shadow-2xs font-extrabold'
                            : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        Fixed
                      </button>
                      <button
                        type="button"
                        onClick={() => { setRunOverheadEdited(true); setRunOverheadMode('PERCENT'); }}
                        className={`text-[9px] font-bold px-1.5 py-0.5 rounded-md transition ${
                          runOverheadMode === 'PERCENT'
                            ? 'bg-white text-blue-700 shadow-2xs font-extrabold'
                            : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        % Percent
                      </button>
                    </div>
                  </div>

                  <div className="relative">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={runOverhead}
                      onChange={(e) => { setRunOverheadEdited(true); setRunOverhead(e.target.value); }}
                      placeholder={runOverheadMode === 'PERCENT' ? 'e.g. 10' : '0'}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-3.5 pr-8 py-2 text-sm font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    {runOverheadMode === 'PERCENT' && (
                      <span className="absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-400">
                        %
                      </span>
                    )}
                  </div>

                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    {runOverheadMode === 'PERCENT' ? (
                      <span className="text-purple-700 font-semibold">
                        = {formatMoney(computedRunOverhead)} ({parseFloat(runOverhead) || 0}% of {formatMoney(runRawMaterialCost)} materials)
                      </span>
                    ) : (
                      <>
                        {!runOverheadEdited && (activeRunRecipe?.estimatedOverheadCost || 0) > 0 ? (
                          <span className="text-blue-700 font-semibold">
                            From recipe: {formatMoney(activeRunRecipe?.estimatedOverheadCost || 0)} per batch x {parseFloat(multiplier.toFixed(3))}
                          </span>
                        ) : (
                          <>
                            Labor / electricity
                            {runOverheadEdited && (activeRunRecipe?.estimatedOverheadCost || 0) > 0 && (
                              <button
                                type="button"
                                onClick={() => setRunOverheadEdited(false)}
                                className="ml-1 text-blue-600 font-bold underline"
                              >
                                Use recipe ({formatMoney(recipeOverheadForRun)})
                              </button>
                            )}
                          </>
                        )}
                        {runRawMaterialCost > 0 && parseFloat(runOverhead) > 0 && (
                          <span className="text-purple-600 ml-1 font-semibold">
                            (= {((parseFloat(runOverhead) / runRawMaterialCost) * 100).toFixed(1)}% of materials)
                          </span>
                        )}
                      </>
                    )}
                  </span>
                </div>
              </div>

              {/* Raw Materials Requirement Live Preview */}
              {activeRunRecipe && (
                <div className="p-3.5 bg-slate-50 rounded-2xl border border-slate-200/80 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                      Materials Required for {activeRunRecipe.product?.isFilling ? formatIngredientQty(targetOutput, activeRunRecipe.product.unit) : `${targetOutput} Units`}:
                    </span>
                    <span className="text-[10px] font-bold text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full">
                      Batch Multiplier: {multiplier.toFixed(2)}x
                    </span>
                  </div>

                  <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
                    {activeRunRecipe.items.map((item) => {
                      const needed = item.quantity * multiplier;
                      const avail = item.componentProduct?.currentStock || 0;
                      const hasEnough = avail >= needed;

                      return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between text-xs py-1.5 px-2.5 rounded-xl bg-white border border-slate-200/60"
                        >
                          <div>
                            <span className="font-bold text-slate-800 block">
                              {item.componentProduct?.name}
                            </span>
                            <span className="text-[10px] text-slate-400">
                              Stock: {formatIngredientQty(avail, item.componentProduct?.unit)}
                            </span>
                          </div>

                          <div className="text-right">
                            <span className="font-mono font-bold text-slate-900 block">
                              {formatIngredientQty(needed, item.componentProduct?.unit)}
                            </span>
                            <span
                              className={`text-[9px] font-bold px-1.5 py-0.2 rounded ${
                                hasEnough ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'
                              }`}
                            >
                              {hasEnough ? 'Sufficient' : 'Short'}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Live Cost Summary Preview */}
              {activeRunRecipe && (
                <div className="p-3 bg-blue-50/70 rounded-2xl border border-blue-100/80 flex items-center justify-between text-xs">
                  <div>
                    <span className="text-[10px] text-blue-800 font-bold uppercase tracking-wider block">
                      Total Production Cost
                    </span>
                    <span className="text-sm font-mono font-bold text-blue-950">
                      {formatMoney(runRawMaterialCost + computedRunOverhead)}
                    </span>
                    <span className="text-[10px] text-slate-500 block">
                      Materials: {formatMoney(runRawMaterialCost)} + Overhead: {formatMoney(computedRunOverhead)}
                    </span>
                  </div>
                  <div className="text-right">
                    <span className="text-[10px] text-emerald-800 font-bold uppercase tracking-wider block">
                      Est. Unit Cost
                    </span>
                    <span className="text-sm font-mono font-bold text-emerald-700">
                      {formatMoney(targetOutput > 0 ? (runRawMaterialCost + computedRunOverhead) / targetOutput : 0)}
                    </span>
                    <span className="text-[10px] text-slate-500 block">
                      per {activeRunRecipe?.product?.unit || 'Unit'}
                    </span>
                  </div>
                </div>
              )}

              {/* Operator & Notes */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Production Line / Operator
                  </label>
                  <input
                    type="text"
                    value={runProducedBy}
                    onChange={(e) => setRunProducedBy(e.target.value)}
                    placeholder="e.g. Line 1 / Shift A"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Batch Remarks (Optional)
                  </label>
                  <input
                    type="text"
                    value={runNotes}
                    onChange={(e) => setRunNotes(e.target.value)}
                    placeholder="e.g. Standard production run"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>
            </form>

            <div className="p-4 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setIsRunModalOpen(false)}
                disabled={submittingRun}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-200 transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleExecuteRun}
                disabled={submittingRun || !runRecipeId || targetOutput <= 0}
                className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 active:scale-[0.98] text-white text-xs font-bold rounded-xl shadow-xs transition flex items-center gap-2 disabled:opacity-50"
              >
                <PackageCheck className="w-4 h-4" />
                <span>{submittingRun ? 'Executing Batch...' : 'Confirm & Produce Batch'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 2: New BOM Recipe Modal */}
      {isRecipeModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-fadeIn">
          <div className="bg-white w-full max-w-xl rounded-3xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col max-h-[92vh]">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                  <Sparkles className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-sm sm:text-base font-bold text-slate-900">
                    {recipeMode === 'FILLING'
                      ? (editingRecipe ? `Edit Filling: ${editingRecipe.name}` : 'New Filling')
                      : (editingRecipe ? `Edit Recipe: ${editingRecipe.name}` : 'Define BOM Recipe')}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {recipeMode === 'FILLING'
                      ? 'Raw materials used to make one batch of this filling.'
                      : editingRecipe
                      ? 'Update ingredients, fillings, yield, overhead, and formula specifications.'
                      : 'Configure finished product recipe, raw materials and fillings.'}
                  </p>
                </div>
              </div>
              <button
                onClick={() => {
                  setIsRecipeModalOpen(false);
                  setEditingRecipe(null);
                }}
                className="w-8 h-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleSaveRecipe} className="p-5 space-y-4 overflow-y-auto flex-1">
              <div>
                <label className="text-xs font-bold text-slate-700 block mb-1">
                  {recipeMode === 'FILLING' ? 'Filling Name *' : 'Recipe Name *'}
                </label>
                <input
                  type="text"
                  required
                  value={recipeName}
                  onChange={(e) => setRecipeName(e.target.value)}
                  placeholder={recipeMode === 'FILLING' ? 'e.g. Coconut Filling' : 'e.g. Fish Bun (Pack of 10)'}
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>

              {recipeMode === 'FILLING' ? (
                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Filling Made per Batch *
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="0.001"
                      step="any"
                      required
                      value={recipeYield}
                      onChange={(e) => setRecipeYield(e.target.value)}
                      className="w-32 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-mono font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    <select
                      value={recipeYieldUnit}
                      onChange={(e) => setRecipeYieldUnit(e.target.value as 'KG' | 'g')}
                      className="w-20 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl px-2 py-2 text-xs font-bold focus:outline-none focus:ring-2 focus:ring-amber-500 cursor-pointer"
                    >
                      <option value="KG">KG</option>
                      <option value="g">g</option>
                    </select>
                    <span className="text-[11px] text-slate-500">
                      Total weight of filling one batch of these raw materials makes.
                    </span>
                  </div>
                </div>
              ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Target Finished Product *
                  </label>
                  <select
                    required
                    value={recipeProductId}
                    onChange={(e) => setRecipeProductId(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                  >
                    <option value="">Select Finished Good to Produce...</option>
                    {finishedGoods.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.sku})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Standard Batch Yield (Units) *
                  </label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={recipeYield}
                    onChange={(e) => setRecipeYield(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-mono font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>
              )}

              {/* Recipe Items Table */}
              <div className="space-y-2 pt-2 border-t border-slate-100">
                <div className="flex items-center justify-between">
                  <div>
                    <label className="text-xs font-bold text-slate-700 uppercase tracking-wider block">
                      Components & Raw Materials *
                    </label>
                    <span className="text-[10px] text-slate-400">
                      Raw ingredients consumed per batch
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingRawMaterial(null);
                        setIsRawMaterialModalOpen(true);
                      }}
                      className="text-xs font-semibold text-purple-600 hover:text-purple-700 flex items-center gap-1 bg-purple-50 px-2.5 py-1 rounded-xl border border-purple-100 transition"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>New Raw Material</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => addRecipeRow('RAW')}
                      className="text-xs font-bold text-blue-600 hover:text-blue-700 flex items-center gap-1 bg-blue-50 px-2.5 py-1 rounded-xl border border-blue-100 transition"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Row</span>
                    </button>
                  </div>
                </div>

                <div className="space-y-2.5">
                  {recipeItems.map((row, idx) => {
                    if ((row.kind || 'RAW') !== 'RAW') return null;
                    const selectedComp = rawMaterials.find(p => p.id === row.componentProductId);
                    const isWeight = selectedComp && isWeightUnit(selectedComp.unit);
                    const numQty = parseFloat(row.quantity as string) || 0;

                    return (
                      <div key={idx} className="p-2.5 bg-slate-50 rounded-2xl border border-slate-200/70 space-y-1.5">
                        <div className="flex items-center gap-2">
                          <select
                            value={row.componentProductId}
                            onChange={(e) => updateRecipeRow(idx, 'componentProductId', e.target.value)}
                            className="flex-1 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 font-medium"
                          >
                            <option value="">Select Raw Material / Ingredient...</option>
                            {rawMaterials.length === 0 ? (
                              <option value="" disabled>No raw materials registered — click "+ New Raw Material" above</option>
                            ) : (
                              rawMaterials.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name} • Stock: {formatIngredientQty(p.currentStock, p.unit)}
                                </option>
                              ))
                            )}
                          </select>

                          <div className="w-24">
                            <input
                              type="number"
                              step="any"
                              min="0.0001"
                              required
                              value={row.quantity}
                              onChange={(e) => updateRecipeRow(idx, 'quantity', e.target.value)}
                              placeholder={isWeight ? 'e.g. 1.5' : 'Qty'}
                              className="w-full bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 text-center"
                            />
                          </div>

                          {isWeight ? (
                            <select
                              value={row.unit || 'KG'}
                              onChange={(e) => updateRecipeRow(idx, 'unit', e.target.value)}
                              className="w-20 bg-purple-50 border border-purple-200 text-purple-900 rounded-lg px-2 py-1.5 text-xs font-bold focus:outline-none focus:ring-2 focus:ring-purple-500 cursor-pointer"
                              title="Recipe unit (KG or g)"
                            >
                              <option value="KG">KG</option>
                              <option value="g">g</option>
                            </select>
                          ) : (
                            <span className="w-16 px-2 py-1.5 bg-slate-100 text-slate-600 rounded-lg text-xs font-semibold text-center shrink-0">
                              {selectedComp?.unit || 'Unit'}
                            </span>
                          )}

                          {recipeItems.filter((r) => (r.kind || 'RAW') === 'RAW').length > 1 && (
                            <button
                              type="button"
                              onClick={() => removeRecipeRow(idx)}
                              className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg transition"
                              title="Remove item"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>

                        {/* Live Conversion Helper Note */}
                        {isWeight && numQty > 0 && selectedComp && isGramUnit(selectedComp.unit) && (
                          <div className="text-[11px] font-medium text-purple-800 bg-purple-50 px-2.5 py-1 rounded-xl flex items-center justify-between border border-purple-100 animate-fadeIn">
                            <span>
                              Recipe: <strong>{row.quantity} {row.unit || 'KG'}</strong>
                            </span>
                            <span className="font-mono font-bold text-purple-700">
                              {row.unit === 'g'
                                ? (numQty >= 1000 ? `= ${(numQty / 1000).toFixed(2)} KG` : 'Direct Grams')
                                : `= ${(numQty * 1000).toLocaleString()} grams in inventory`}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Fillings used in this recipe (finished products only) */}
              {recipeMode === 'PRODUCT' && (
                <div className="space-y-2 pt-2 border-t border-slate-100">
                  <div className="flex items-center justify-between">
                    <div>
                      <label className="text-xs font-bold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                        <Croissant className="w-3.5 h-3.5 text-amber-600" />
                        Fillings
                      </label>
                      <span className="text-[10px] text-slate-400">
                        Fillings used per batch (optional)
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => addRecipeRow('FILLING')}
                      disabled={fillings.length === 0}
                      className="text-xs font-bold text-amber-700 hover:text-amber-800 flex items-center gap-1 bg-amber-50 px-2.5 py-1 rounded-xl border border-amber-200 transition disabled:opacity-50 disabled:cursor-not-allowed"
                      title={fillings.length === 0 ? 'Create fillings in the Fillings tab first' : 'Add a filling'}
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add Filling</span>
                    </button>
                  </div>

                  {fillings.length === 0 ? (
                    <p className="text-[11px] text-slate-400">
                      No fillings yet. Create them in the <strong>Fillings</strong> tab to use them here.
                    </p>
                  ) : !recipeItems.some((r) => r.kind === 'FILLING') ? (
                    <p className="text-[11px] text-slate-400">No fillings added. Tap "Add Filling" to include one.</p>
                  ) : null}

                  <div className="space-y-2.5">
                    {recipeItems.map((row, idx) => {
                      if (row.kind !== 'FILLING') return null;
                      const selectedFilling = fillings.find((f) => f.id === row.componentProductId);
                      const isWeight = !selectedFilling || isWeightUnit(selectedFilling.unit);
                      const numQty = parseFloat(row.quantity as string) || 0;
                      return (
                        <div key={idx} className="p-2.5 bg-amber-50/50 rounded-2xl border border-amber-200/70 space-y-1.5">
                          <div className="flex items-center gap-2">
                            <select
                              value={row.componentProductId}
                              onChange={(e) => updateRecipeRow(idx, 'componentProductId', e.target.value)}
                              className="flex-1 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-500 font-medium"
                            >
                              <option value="">Select Filling...</option>
                              {fillings.map((f) => (
                                <option key={f.id} value={f.id}>
                                  {f.name} • Stock: {formatIngredientQty(f.currentStock, f.unit)}
                                </option>
                              ))}
                            </select>

                            <div className="w-24">
                              <input
                                type="number"
                                step="any"
                                min="0.0001"
                                required
                                value={row.quantity}
                                onChange={(e) => updateRecipeRow(idx, 'quantity', e.target.value)}
                                placeholder={isWeight ? 'e.g. 1.5' : 'Qty'}
                                className="w-full bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-mono font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-500 text-center"
                              />
                            </div>

                            {isWeight ? (
                              <select
                                value={row.unit || 'KG'}
                                onChange={(e) => updateRecipeRow(idx, 'unit', e.target.value)}
                                className="w-20 bg-amber-50 border border-amber-200 text-amber-900 rounded-lg px-2 py-1.5 text-xs font-bold focus:outline-none focus:ring-2 focus:ring-amber-500 cursor-pointer"
                                title="Recipe unit (KG or g)"
                              >
                                <option value="KG">KG</option>
                                <option value="g">g</option>
                              </select>
                            ) : (
                              <span className="w-16 px-2 py-1.5 bg-slate-100 text-slate-600 rounded-lg text-xs font-semibold text-center shrink-0">
                                {selectedFilling?.unit || 'Unit'}
                              </span>
                            )}

                            <button
                              type="button"
                              onClick={() => removeRecipeRow(idx)}
                              className="p-1.5 text-slate-400 hover:text-rose-600 rounded-lg transition"
                              title="Remove filling"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          {selectedFilling && numQty > 0 && isGramUnit(selectedFilling.unit) && (
                            <div className="text-[11px] font-medium text-amber-900 bg-amber-50 px-2.5 py-1 rounded-xl flex items-center justify-between border border-amber-100">
                              <span>
                                Per batch: <strong>{row.quantity} {row.unit || 'KG'}</strong>
                                {parseInt(recipeYield || '0', 10) > 0 && (
                                  <> • per piece: <strong>{formatIngredientQty(convertToInventoryBaseQty(numQty, row.unit || 'KG', selectedFilling.unit) / parseInt(recipeYield, 10), selectedFilling.unit)}</strong></>
                                )}
                              </span>
                              <span className="font-mono font-bold text-amber-700">
                                {row.unit === 'g' ? 'Direct Grams' : `= ${(numQty * 1000).toLocaleString()} g`}
                              </span>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Overhead & Remarks */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-100">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-slate-700">
                      Est. Overhead Cost per Batch
                    </label>
                    <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/60">
                      <button
                        type="button"
                        onClick={() => setRecipeOverheadMode('FIXED')}
                        className={`text-[9px] font-bold px-1.5 py-0.5 rounded-md transition ${
                          recipeOverheadMode === 'FIXED'
                            ? 'bg-white text-blue-700 shadow-2xs font-extrabold'
                            : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        Fixed
                      </button>
                      <button
                        type="button"
                        onClick={() => setRecipeOverheadMode('PERCENT')}
                        className={`text-[9px] font-bold px-1.5 py-0.5 rounded-md transition ${
                          recipeOverheadMode === 'PERCENT'
                            ? 'bg-white text-blue-700 shadow-2xs font-extrabold'
                            : 'text-slate-500 hover:text-slate-700'
                        }`}
                      >
                        % Percent
                      </button>
                    </div>
                  </div>

                  <div className="relative">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={recipeOverhead}
                      onChange={(e) => setRecipeOverhead(e.target.value)}
                      placeholder={recipeOverheadMode === 'PERCENT' ? 'e.g. 10' : '0.00'}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                    {recipeOverheadMode === 'PERCENT' && (
                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-400">
                        %
                      </span>
                    )}
                  </div>

                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    {recipeOverheadMode === 'PERCENT' ? (
                      <span className="text-purple-700 font-semibold">
                        = {formatMoney(computedRecipeOverhead)} ({parseFloat(recipeOverhead) || 0}% of {formatMoney(recipeBatchMaterialCost)} batch materials)
                      </span>
                    ) : (
                      recipeBatchMaterialCost > 0 && parseFloat(recipeOverhead) > 0 && (
                        <span className="text-purple-600 font-semibold">
                          (= {((parseFloat(recipeOverhead) / recipeBatchMaterialCost) * 100).toFixed(1)}% of batch materials)
                        </span>
                      )
                    )}
                  </span>
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-700 block mb-1">
                    Recipe Notes (Optional)
                  </label>
                  <input
                    type="text"
                    value={recipeNotes}
                    onChange={(e) => setRecipeNotes(e.target.value)}
                    placeholder="e.g. Standard formula 2026"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>
            </form>

            <div className="p-4 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setIsRecipeModalOpen(false);
                  setEditingRecipe(null);
                }}
                disabled={submittingRecipe}
                className="px-4 py-2 rounded-xl text-xs font-bold text-slate-600 hover:bg-slate-200 transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveRecipe}
                // A new filling has no product yet: its stock item is created on save
                disabled={
                  submittingRecipe ||
                  !recipeName.trim() ||
                  (recipeMode === 'PRODUCT' && !recipeProductId)
                }
                className={`px-5 py-2.5 active:scale-[0.98] text-white text-xs font-bold rounded-xl shadow-xs transition flex items-center gap-2 disabled:opacity-50 ${
                  recipeMode === 'FILLING' ? 'bg-amber-600 hover:bg-amber-700' : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                <Check className="w-4 h-4" />
                <span>
                  {recipeMode === 'FILLING'
                    ? submittingRecipe
                      ? 'Saving Filling...'
                      : editingRecipe
                      ? 'Update Filling'
                      : 'Save Filling'
                    : submittingRecipe
                    ? 'Saving Recipe...'
                    : editingRecipe
                    ? 'Update Recipe'
                    : 'Save BOM Recipe'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal 3: Production Run Detail & Consumed Items Modal */}
      {selectedRunDetail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/60 backdrop-blur-xs animate-fadeIn">
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl border border-slate-100 overflow-hidden flex flex-col max-h-[92vh]">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
                  <CheckCircle2 className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-xs font-bold text-blue-700">
                      {selectedRunDetail.batchNumber}
                    </span>
                    <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">
                      {selectedRunDetail.status}
                    </span>
                  </div>
                  <h3 className="text-sm font-bold text-slate-900">
                    {selectedRunDetail.recipe?.product?.name}
                  </h3>
                </div>
              </div>
              <button
                onClick={() => setSelectedRunDetail(null)}
                className="w-8 h-8 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto flex-1 text-xs">
              {/* Batch Cost Summary Card */}
              <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/80 grid grid-cols-2 gap-3">
                <div>
                  <span className="text-slate-400 font-bold block text-[10px] uppercase">
                    Output Manufactured
                  </span>
                  <span className="text-base font-bold font-mono text-emerald-600">
                    {selectedRunDetail.actualQuantity} Units
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 font-bold block text-[10px] uppercase">
                    Calculated Unit Cost
                  </span>
                  <span className="text-base font-bold font-mono text-slate-900">
                    {formatMoney(selectedRunDetail.unitCost)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 font-bold block text-[10px] uppercase">
                    Raw Materials Cost
                  </span>
                  <span className="font-mono font-bold text-slate-700">
                    {formatMoney(selectedRunDetail.totalRawMaterialCost)}
                  </span>
                </div>
                <div>
                  <span className="text-slate-400 font-bold block text-[10px] uppercase">
                    Overhead Cost
                  </span>
                  {overheadEdit === null ? (
                    <div className="flex items-center gap-2">
                      <span className="font-mono font-bold text-slate-700">
                        {formatMoney(selectedRunDetail.overheadCost)}
                      </span>
                      {selectedRunDetail.status !== 'CANCELLED' && (
                        <button
                          onClick={() => setOverheadEdit(String(selectedRunDetail.overheadCost || 0))}
                          className="flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11px] font-bold text-blue-600 bg-blue-50 hover:bg-blue-100 transition"
                          title="Correct a wrongly entered overhead cost"
                        >
                          <Pencil className="w-3 h-3" /> Edit
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5 mt-0.5">
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        autoFocus
                        value={overheadEdit}
                        onChange={(e) => setOverheadEdit(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') saveOverheadCorrection(); if (e.key === 'Escape') setOverheadEdit(null); }}
                        className="w-28 px-2 py-1 rounded-lg border border-blue-300 font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-200"
                      />
                      <button
                        onClick={saveOverheadCorrection}
                        disabled={savingOverhead}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 transition"
                      >
                        {savingOverhead ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        onClick={() => setOverheadEdit(null)}
                        disabled={savingOverhead}
                        className="px-2 py-1 rounded-lg text-[11px] font-bold text-slate-500 hover:bg-slate-100 transition"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
                {overheadEdit !== null && (() => {
                  const v = parseFloat(overheadEdit);
                  const qty = selectedRunDetail.actualQuantity > 0 ? selectedRunDetail.actualQuantity : selectedRunDetail.targetQuantity;
                  const newUnit = !isNaN(v) && v >= 0 && qty > 0 ? ((selectedRunDetail.totalRawMaterialCost || 0) + v) / qty : null;
                  return (
                    <div className="col-span-2 p-2.5 rounded-xl bg-blue-50 border border-blue-100 text-[11px] text-blue-800 leading-relaxed">
                      {newUnit !== null && (
                        <span className="block font-bold">
                          New unit cost: {formatMoney(newUnit)} (was {formatMoney(selectedRunDetail.unitCost)})
                        </span>
                      )}
                      The product's cost price is recalculated, so Profit &amp; Loss, product profit and stock value reports all use the corrected cost.
                    </div>
                  );
                })()}
                {overheadResult && (
                  <div className={`col-span-2 p-2.5 rounded-xl text-[11px] font-semibold leading-relaxed border ${overheadResult.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-rose-50 border-rose-200 text-rose-800'}`}>
                    {overheadResult.text}
                  </div>
                )}
              </div>

              {/* Consumed Raw Materials List */}
              <div className="space-y-2">
                <span className="text-xs font-bold text-slate-700 uppercase tracking-wider block">
                  Raw Materials Consumed in this Batch:
                </span>
                <div className="space-y-1.5">
                  {selectedRunDetail.items?.map((item) => (
                    <div
                      key={item.id}
                      className="p-2.5 rounded-xl border border-slate-200/60 bg-white flex items-center justify-between"
                    >
                      <div>
                        <span className="font-bold text-slate-900 block">{item.product?.name}</span>
                        <span className="text-[10px] text-slate-400 font-mono">
                          {formatMoney(item.unitCost)} per {item.product?.unit}
                        </span>
                      </div>
                      <div className="text-right">
                        <span className="font-mono font-bold text-slate-900 block">
                          {formatIngredientQty(item.actualQuantity, item.product?.unit)}
                        </span>
                        <span className="text-[10px] font-mono text-slate-500">
                          {formatMoney(item.lineCost)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="p-4 bg-slate-50 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
              {/* Format Toggle: 80mm Thermal vs A4 */}
              <div className="inline-flex items-center bg-slate-200/80 p-1 rounded-xl">
                {(['80mm', 'a4'] as const).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => setBatchPrintFormat(fmt)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                      batchPrintFormat === fmt
                        ? 'bg-white text-slate-900 shadow-2xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {fmt === '80mm' ? '80mm Thermal' : 'A4 Sheet'}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2 ml-auto">
                <button
                  type="button"
                  onClick={() => setSelectedRunDetail(null)}
                  className="px-4 py-2 bg-slate-200 hover:bg-slate-300 rounded-xl text-xs font-bold text-slate-700 cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() =>
                    printReceiptElement(
                      'printable-batch-detail',
                      batchPrintFormat,
                      `Batch-${selectedRunDetail.batchNumber}`
                    )
                  }
                  className="px-4 py-2 bg-[#0071E3] hover:bg-blue-600 active:scale-[0.98] text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-xs transition cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print {batchPrintFormat === '80mm' ? '80mm' : 'A4'}</span>
                </button>
              </div>
            </div>

            {/* Dedicated Off-Screen Printable Layout (80mm Thermal & A4) */}
            <div className="fixed -left-[9999px] top-0 pointer-events-none" aria-hidden="true">
              {batchPrintFormat === '80mm' ? (
                <div
                  id="printable-batch-detail"
                  className="receipt-80mm w-[300px] bg-white p-2 text-black font-mono text-[12px] leading-snug font-bold"
                >
                  <div className="text-center pb-1.5">
                    <div className="flex justify-center mb-1">
                      <img src={sunbakersLogo} alt="SunBakers" className="w-12 h-12 object-contain rounded-full" />
                    </div>
                    <div className="text-sm font-black uppercase">SUNBAKERS DISTRIBUTORS</div>
                    <div className="text-[10px]">Production Batch Summary</div>
                  </div>
                  <div className="border-t-2 border-black my-1" />
                  <div className="text-center font-black text-xs py-0.5">
                    *** BATCH PRODUCTION SHEET ***
                  </div>
                  <div className="border-t-2 border-black border-dashed my-1" />
                  <div className="space-y-0.5 text-[11px]">
                    <div className="flex justify-between">
                      <span>Batch #:</span>
                      <span className="font-black">{selectedRunDetail.batchNumber}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Status:</span>
                      <span>{selectedRunDetail.status}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Product:</span>
                      <span className="font-black">{selectedRunDetail.recipe?.product?.name}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Date:</span>
                      <span>{new Date(selectedRunDetail.createdAt).toLocaleString()}</span>
                    </div>
                  </div>
                  <div className="border-t-2 border-black border-dashed my-1.5" />
                  <div className="space-y-0.5 text-[11px]">
                    <div className="flex justify-between font-black">
                      <span>Output Manufactured:</span>
                      <span>{selectedRunDetail.actualQuantity} Units</span>
                    </div>
                    <div className="flex justify-between font-black">
                      <span>Calculated Unit Cost:</span>
                      <span>{formatMoney(selectedRunDetail.unitCost)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Raw Materials Cost:</span>
                      <span>{formatMoney(selectedRunDetail.totalRawMaterialCost)}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Overhead Cost:</span>
                      <span>{formatMoney(selectedRunDetail.overheadCost)}</span>
                    </div>
                    <div className="flex justify-between font-black border-t border-black pt-0.5 mt-0.5">
                      <span>Total Batch Cost:</span>
                      <span>
                        {formatMoney((selectedRunDetail.totalRawMaterialCost || 0) + (selectedRunDetail.overheadCost || 0))}
                      </span>
                    </div>
                  </div>
                  <div className="border-t-2 border-black my-1.5" />
                  <div className="text-[10px] font-black uppercase mb-1">
                    RAW MATERIALS CONSUMED:
                  </div>
                  <div className="space-y-1 text-[11px]">
                    {selectedRunDetail.items?.map((item) => (
                      <div key={item.id} className="border-b border-black border-dotted pb-1">
                        <div className="flex justify-between font-black">
                          <span>{item.product?.name}</span>
                          <span>{formatMoney(item.lineCost)}</span>
                        </div>
                        <div className="flex justify-between text-[10px]">
                          <span>{formatMoney(item.unitCost)} / {item.product?.unit}</span>
                          <span>{formatIngredientQty(item.actualQuantity, item.product?.unit)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="text-center text-[10px] mt-2 pt-1 border-t border-black">
                    Printed on {new Date().toLocaleString()}
                  </div>
                </div>
              ) : (
                <div
                  id="printable-batch-detail"
                  className="w-[740px] bg-white p-8 text-slate-900 font-sans text-xs space-y-5"
                >
                  {/* A4 Header */}
                  <div className="flex items-center justify-between border-b-2 border-slate-900 pb-4">
                    <div className="flex items-center gap-3">
                      <img src={sunbakersLogo} alt="SunBakers" className="w-12 h-12 object-contain rounded-full border border-slate-200" />
                      <div>
                        <h1 className="text-lg font-black uppercase tracking-tight text-slate-900">
                          SunBakers Distributors
                        </h1>
                        <p className="text-xs text-slate-500 font-semibold">
                          Manufacturing &amp; Production Batch Report
                        </p>
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="font-mono text-sm font-black text-blue-700">
                        {selectedRunDetail.batchNumber}
                      </div>
                      <div className="text-[11px] font-bold text-emerald-700 uppercase">
                        Status: {selectedRunDetail.status}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {new Date(selectedRunDetail.createdAt).toLocaleString()}
                      </div>
                    </div>
                  </div>

                  {/* Product & Cost Summary */}
                  <div>
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-1">
                      Manufactured Product
                    </div>
                    <div className="text-base font-bold text-slate-900 mb-3">
                      {selectedRunDetail.recipe?.product?.name}
                    </div>
                    <div className="grid grid-cols-5 gap-3 p-4 bg-slate-50 border border-slate-200 rounded-xl">
                      <div>
                        <span className="text-[10px] font-bold text-slate-400 uppercase block">Output</span>
                        <span className="text-sm font-black font-mono text-emerald-700">
                          {selectedRunDetail.actualQuantity} Units
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold text-slate-400 uppercase block">Unit Cost</span>
                        <span className="text-sm font-black font-mono text-slate-900">
                          {formatMoney(selectedRunDetail.unitCost)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold text-slate-400 uppercase block">Raw Materials</span>
                        <span className="text-sm font-bold font-mono text-slate-800">
                          {formatMoney(selectedRunDetail.totalRawMaterialCost)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold text-slate-400 uppercase block">Overhead</span>
                        <span className="text-sm font-bold font-mono text-slate-800">
                          {formatMoney(selectedRunDetail.overheadCost)}
                        </span>
                      </div>
                      <div>
                        <span className="text-[10px] font-bold text-slate-400 uppercase block">Total Cost</span>
                        <span className="text-sm font-black font-mono text-slate-900">
                          {formatMoney((selectedRunDetail.totalRawMaterialCost || 0) + (selectedRunDetail.overheadCost || 0))}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Raw Materials Table */}
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wider text-slate-700 mb-2">
                      Raw Materials Consumed in This Batch
                    </h3>
                    <table className="w-full border-collapse text-xs border border-slate-200">
                      <thead>
                        <tr className="bg-slate-100 text-slate-600 text-[10px] font-bold uppercase border-b border-slate-200">
                          <th className="p-2.5 text-left">#</th>
                          <th className="p-2.5 text-left">Raw Material</th>
                          <th className="p-2.5 text-right">Unit Rate</th>
                          <th className="p-2.5 text-right">Qty Consumed</th>
                          <th className="p-2.5 text-right">Line Cost</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200">
                        {selectedRunDetail.items?.map((item, idx) => (
                          <tr key={item.id}>
                            <td className="p-2.5 font-mono text-slate-500">{idx + 1}</td>
                            <td className="p-2.5 font-bold text-slate-900">{item.product?.name}</td>
                            <td className="p-2.5 text-right font-mono text-slate-600">
                              {formatMoney(item.unitCost)} / {item.product?.unit}
                            </td>
                            <td className="p-2.5 text-right font-mono font-bold text-slate-900">
                              {formatIngredientQty(item.actualQuantity, item.product?.unit)}
                            </td>
                            <td className="p-2.5 text-right font-mono font-bold text-slate-900">
                              {formatMoney(item.lineCost)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Raw Material Add/Edit Modal */}
      <ProductModal
        isOpen={isRawMaterialModalOpen}
        product={editingRawMaterial}
        defaultIsRawMaterial={true}
        onClose={() => {
          setIsRawMaterialModalOpen(false);
          setEditingRawMaterial(null);
        }}
        onSaved={loadAllData}
      />
    </div>
  );
};
