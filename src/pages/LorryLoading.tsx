import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Truck,
  Plus,
  PackageCheck,
  CheckCircle2,
  Calendar,
  AlertCircle,
  AlertTriangle,
  FileSpreadsheet,
  Boxes,
  Compass,
  RotateCcw,
  Search,
  ChevronDown,
  X,
  Printer
} from 'lucide-react';
import { Lorry, Product, LorryLoading as LorryLoadingType, LorryTransfer } from '../types';
import { LorryService, ProductService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { LorryLoadingPrintModal } from '../components/LorryLoadingPrintModal';
import { InterLorryTransferModal } from '../components/InterLorryTransferModal';
import { InterLorryTransferPrintModal } from '../components/InterLorryTransferPrintModal';
import { InfoTooltip } from '../components/Tooltip';
import { useLiveRefresh } from '../hooks/useLiveRefresh';
import { QtyInput } from '../components/QtyInput';

// Kg / Litre items can be loaded in decimals (10.5 = 10 Kg 500 g): keep sums free of float noise
const roundQ = (n: number) => Math.round(n * 1000) / 1000;

interface LoadingRow {
  productId: string;
  quantity: number;
  freeQuantity?: number;
}

export interface LorryLoadingProps {
  isActive?: boolean;
}

export const LorryLoading: React.FC<LorryLoadingProps> = ({ isActive = true }) => {
  const { formatMoney } = useCurrency();
  const [lorries, setLorries] = useState<Lorry[]>([]);
  const [selectedLorryId, setSelectedLorryId] = useState<string>('');
  const [warehouseProducts, setWarehouseProducts] = useState<Product[]>([]);
  const [activeLoading, setActiveLoading] = useState<LorryLoadingType | null>(null);
  const [loadingRows, setLoadingRows] = useState<LoadingRow[]>([
    { productId: '', quantity: 0 }
  ]);
  const [notes, setNotes] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Duplicate item confirmation modal state
  const [duplicateConfirm, setDuplicateConfirm] = useState<{
    product: Product;
    targetIndex: number;
    existingRowIndex: number;
    existingQty: number;
    newQty: number;
    existingFreeQty?: number;
    newFreeQty?: number;
    isQuickAdd?: boolean;
  } | null>(null);

  // Printing state for morning lorry load
  const [printLoadingData, setPrintLoadingData] = useState<LorryLoadingType | null>(null);
  const [isPrintModalOpen, setIsPrintModalOpen] = useState<boolean>(false);

  // On-Route Inter-Lorry Transfer Modal
  const [isTransferModalOpen, setIsTransferModalOpen] = useState<boolean>(false);
  const [isTransferPrintModalOpen, setIsTransferPrintModalOpen] = useState<boolean>(false);
  const [activeTransferSlip, setActiveTransferSlip] = useState<LorryTransfer | null>(null);

  // Search & Combobox states for items
  const [activeDropdownIndex, setActiveDropdownIndex] = useState<number | null>(null);
  const [rowSearchQueries, setRowSearchQueries] = useState<Record<number, string>>({});
  const [quickSearch, setQuickSearch] = useState<string>('');

  // Floating info panels (Today's Active Loading / Floating Inventory Inside Lorry)
  const [infoPanel, setInfoPanel] = useState<'loading' | 'inventory' | null>(null);
  useEffect(() => {
    if (!infoPanel) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setInfoPanel(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [infoPanel]);
  const dropdownContainerRef = useRef<HTMLDivElement | null>(null);

  // Close dropdown on click outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (dropdownContainerRef.current && !dropdownContainerRef.current.contains(e.target as Node)) {
        setActiveDropdownIndex(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Helper: check if a product has available units in warehouse
  const hasAvailableUnits = (p: Product) => {
    const paid = Number(p.currentStock) || 0;
    const free = Number(p.freeStock) || 0;
    return paid > 0 || free > 0;
  };

  const getFilteredProductsForRow = (query: string) => {
    // Only products with available warehouse stock (> 0 paid or > 0 free)
    const availableOnly = warehouseProducts.filter(hasAvailableUnits);
    if (!query.trim()) return availableOnly;
    const q = query.toLowerCase().trim();
    return availableOnly.filter(p =>
      p.name.toLowerCase().includes(q) ||
      p.sku.toLowerCase().includes(q) ||
      (p.category && p.category.toLowerCase().includes(q))
    );
  };

  const quickSearchResults = useMemo(() => {
    if (!quickSearch.trim()) return [];
    const q = quickSearch.toLowerCase().trim();
    return warehouseProducts.filter(p =>
      hasAvailableUnits(p) &&
      (
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        (p.category && p.category.toLowerCase().includes(q))
      )
    );
  }, [warehouseProducts, quickSearch]);

  const handleProductSelect = (index: number, selectedProductId: string) => {
    if (!selectedProductId) {
      updateRow(index, 'productId', '');
      return;
    }

    // Check if this product is already in another row
    const existingIndex = loadingRows.findIndex(
      (r, i) => i !== index && r.productId === selectedProductId
    );

    if (existingIndex !== -1) {
      const prod = warehouseProducts.find(p => p.id === selectedProductId);
      if (prod) {
        setDuplicateConfirm({
          product: prod,
          targetIndex: index,
          existingRowIndex: existingIndex,
          existingQty: loadingRows[existingIndex].quantity || 0,
          newQty: loadingRows[index].quantity || 0,
          existingFreeQty: loadingRows[existingIndex].freeQuantity || 0,
          newFreeQty: loadingRows[index].freeQuantity || 0,
          isQuickAdd: false
        });
        return;
      }
    }

    updateRow(index, 'productId', selectedProductId);
  };

  const handleQuickAddProduct = (prod: Product) => {
    if (!hasAvailableUnits(prod)) return;

    // Check if this product is already in loadingRows
    const existingIndex = loadingRows.findIndex(r => r.productId === prod.id);
    if (existingIndex !== -1) {
      const emptyRowIndex = loadingRows.findIndex(r => !r.productId);
      const targetIndex = emptyRowIndex >= 0 ? emptyRowIndex : loadingRows.length;
      setDuplicateConfirm({
        product: prod,
        targetIndex,
        existingRowIndex: existingIndex,
        existingQty: loadingRows[existingIndex].quantity || 0,
        newQty: 0,
        existingFreeQty: loadingRows[existingIndex].freeQuantity || 0,
        newFreeQty: 0,
        isQuickAdd: true
      });
      setQuickSearch('');
      return;
    }

    // If the last or only row is empty, fill it; otherwise append a new row
    const emptyRowIndex = loadingRows.findIndex(r => !r.productId);
    if (emptyRowIndex >= 0) {
      updateRow(emptyRowIndex, 'productId', prod.id);
    } else {
      setLoadingRows([...loadingRows, { productId: prod.id, quantity: 0, freeQuantity: 0 }]);
    }
    setQuickSearch('');
  };

  // Draft persistence
  const DRAFT_KEY = 'distributor_lorry_loading_draft';
  const [hasDraft, setHasDraft] = useState<boolean>(() => {
    try {
      return !!localStorage.getItem(DRAFT_KEY);
    } catch {
      return false;
    }
  });

  // Restore draft on initial load
  useEffect(() => {
    try {
      const saved = localStorage.getItem(DRAFT_KEY);
      if (saved) {
        const d = JSON.parse(saved);
        if (d.selectedLorryId) setSelectedLorryId(d.selectedLorryId);
        if (Array.isArray(d.loadingRows) && d.loadingRows.length > 0) {
          setLoadingRows(d.loadingRows);
        }
        if (d.notes) setNotes(d.notes);
        setHasDraft(true);
      }
    } catch (e) {
      console.warn('Failed to restore loading draft', e);
    }
  }, []);

  // Auto-save draft on any changes
  useEffect(() => {
    const hasContent =
      notes.trim() !== '' ||
      loadingRows.some(r => r.productId !== '' && r.quantity > 0);

    if (hasContent) {
      try {
        localStorage.setItem(
          DRAFT_KEY,
          JSON.stringify({
            selectedLorryId,
            loadingRows,
            notes
          })
        );
        setHasDraft(true);
      } catch (e) {}
    }
  }, [selectedLorryId, loadingRows, notes]);

  const handleClearLoadingForm = () => {
    try {
      localStorage.removeItem(DRAFT_KEY);
    } catch (e) {}
    setLoadingRows([{ productId: '', quantity: 0 }]);
    setNotes('');
    setHasDraft(false);
  };

  useEffect(() => {
    loadData();
  }, []);

  useLiveRefresh(() => {
    loadData();
    if (selectedLorryId) {
      fetchActiveLoading(selectedLorryId);
    }
  }, { isActive });

  const loadData = async () => {
    try {
      const [lorryList, productList] = await Promise.all([
        LorryService.getAll(),
        ProductService.getAll()
      ]);
      setLorries(lorryList);
      setWarehouseProducts(productList.filter(p => !p.isRawMaterial));

      if (lorryList.length > 0 && !selectedLorryId) {
        setSelectedLorryId(lorryList[0].id);
        fetchActiveLoading(lorryList[0].id);
      }
    } catch (err: any) {
      setErrorMessage('Failed to load fleet or inventory data.');
    }
  };

  const fetchActiveLoading = async (lorryId: string) => {
    try {
      const loading = await LorryService.getCurrentLoading(lorryId);
      setActiveLoading(loading);
    } catch (err) {
      setActiveLoading(null);
    }
  };

  const handleLorryChange = (lorryId: string) => {
    setSelectedLorryId(lorryId);
    fetchActiveLoading(lorryId);
    setSuccessMessage(null);
    setErrorMessage(null);
  };

  const selectedLorry = lorries.find(l => l.id === selectedLorryId);

  const addRow = () => {
    setLoadingRows([...loadingRows, { productId: '', quantity: 0, freeQuantity: 0 }]);
  };

  const updateRow = (index: number, field: keyof LoadingRow, value: any) => {
    const updated = [...loadingRows];
    updated[index] = { ...updated[index], [field]: value };
    setLoadingRows(updated);
  };

  const removeRow = (index: number) => {
    if (activeDropdownIndex === index) {
      setActiveDropdownIndex(null);
    }
    if (loadingRows.length === 1) {
      setLoadingRows([{ productId: '', quantity: 0, freeQuantity: 0 }]);
      return;
    }
    setLoadingRows(loadingRows.filter((_, i) => i !== index));
  };

  const calculateTotalUnits = () => {
    return roundQ(loadingRows.reduce((sum, r) => sum + (Number(r.quantity) || 0) + (Number(r.freeQuantity) || 0), 0));
  };

  const calculateTotalEstimatedValue = () => {
    return loadingRows.reduce((sum, r) => {
      const p = warehouseProducts.find(item => item.id === r.productId);
      const totalUnits = (Number(r.quantity) || 0) + (Number(r.freeQuantity) || 0);
      return sum + (p ? p.unitPrice * totalUnits : 0);
    }, 0);
  };

  const handleConfirmLoading = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setSuccessMessage(null);

    const validRows = loadingRows.filter(r => r.productId && ((r.quantity > 0) || ((r.freeQuantity || 0) > 0)));
    if (validRows.length === 0) {
      setErrorMessage('Please add at least one product with a quantity greater than zero.');
      return;
    }

    // A new loading starts a new trip: bills after this point count to the new loading sheet.
    const previousLoading = selectedLorry?.loadings?.[0];
    if (previousLoading && previousLoading.status !== 'SETTLED') {
      const proceed = window.confirm(
        `${selectedLorry?.vehicleNumber} still has an open loading (${previousLoading.loadingNumber}) that has not been settled.\n\n` +
        `Settle it first in Day Settlement so each trip's sales, cash and returns stay separate.\n\n` +
        `Press OK to add this as a new loading anyway (extra stock for the same trip), or Cancel to go back.`
      );
      if (!proceed) return;
    }

    // Verify warehouse inventory
    for (const row of validRows) {
      const prod = warehouseProducts.find(p => p.id === row.productId);
      if (prod) {
        if (prod.currentStock < row.quantity) {
          setErrorMessage(
            `Cannot load ${row.quantity} regular units of "${prod.name}". Only ${prod.currentStock} ${prod.unit} available in warehouse.`
          );
          return;
        }
        if ((row.freeQuantity || 0) > (prod.freeStock || 0)) {
          setErrorMessage(
            `Cannot load ${row.freeQuantity} free issue units of "${prod.name}". Only ${prod.freeStock || 0} ${prod.unit} free stock available in warehouse.`
          );
          return;
        }
      }
    }

    try {
      setSubmitting(true);
      const res = await LorryService.loadMorningStock(selectedLorryId, {
        items: validRows.map(r => ({
          productId: r.productId,
          quantity: r.quantity || 0,
          freeQuantity: r.freeQuantity || 0
        })),
        notes: notes.trim() || undefined
      });

      setSuccessMessage(
        res.toppedUp
          ? `Added ${res.addedUnits ?? 0} units to gate pass ${res.loadingNumber} of Lorry ${selectedLorry?.vehicleNumber} (now ${res.totalLoadedItems} units in total). Warehouse stock deducted.`
          : `Successfully loaded ${res.totalLoadedItems} units into Lorry ${selectedLorry?.vehicleNumber} on gate pass ${res.loadingNumber}! Warehouse stock deducted.`
      );
      setPrintLoadingData(res);
      setIsPrintModalOpen(true);
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch (e) {}
      setHasDraft(false);
      setLoadingRows([{ productId: '', quantity: 0, freeQuantity: 0 }]);
      setNotes('');

      // Refresh data
      await loadData();
      await fetchActiveLoading(selectedLorryId);
    } catch (err: any) {
      setErrorMessage(err.response?.data?.error || err.message || 'Error executing morning loading.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="p-4 sm:p-6 lg:p-8 space-y-5 sm:space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-blue-600 mb-1">
            <Boxes className="w-4 h-4" />
            <span>Step 2: Morning Dispatch Workflow</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900">
            Morning Lorry Loading
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
            Transfer bulk items from Central Warehouse into the 3 route lorries before daily departure.
          </p>
        </div>

        <div className="self-start sm:self-auto flex items-center gap-2">
          <button
            type="button"
            onClick={() => setIsTransferModalOpen(true)}
            className="inline-flex items-center gap-2 px-3.5 py-2 bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-700 hover:to-blue-700 active:scale-95 text-white font-bold text-xs rounded-2xl shadow-2xs transition-all cursor-pointer"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Record Route Exchange Slip</span>
          </button>

          <div className="flex items-center gap-2 text-xs font-medium bg-white px-3 py-1.5 sm:px-3.5 sm:py-2 rounded-2xl border border-slate-200/80 shadow-2xs">
            <Calendar className="w-4 h-4 text-slate-400" />
            <span className="text-slate-600 font-medium">
              Today: {new Date().toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}
            </span>
          </div>
        </div>
      </div>

      {/* Notifications */}
      {successMessage && (
        <div className="p-3.5 sm:p-4 bg-emerald-50 border border-emerald-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-emerald-800 text-xs sm:text-sm font-medium animate-fadeIn">
          <div className="flex items-center gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
            <span>{successMessage}</span>
          </div>
          {printLoadingData && (
            <button
              type="button"
              onClick={() => setIsPrintModalOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-xl font-bold text-xs shadow-2xs transition shrink-0 cursor-pointer self-start sm:self-auto"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Loading Sheet</span>
            </button>
          )}
        </div>
      )}

      {errorMessage && (
        <div className="p-3.5 sm:p-4 bg-rose-50 border border-rose-200 rounded-2xl flex items-center gap-3 text-rose-800 text-xs sm:text-sm font-medium animate-fadeIn">
          <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Lorry Selector Cards (3 Lorries) */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        {lorries.map((lorry) => {
          const isSelected = lorry.id === selectedLorryId;
          const floatingUnits = lorry.lorryStocks?.reduce((sum, s) => roundQ(sum + s.quantity), 0) || 0;
          return (
            <button
              key={lorry.id}
              onClick={() => handleLorryChange(lorry.id)}
              className={`text-left p-5 rounded-3xl border transition-all duration-150 flex flex-col justify-between ${isSelected
                  ? 'bg-blue-600 text-white border-blue-600 shadow-md shadow-blue-500/20 ring-2 ring-blue-600 ring-offset-2'
                  : 'bg-white text-slate-800 border-slate-200/80 hover:border-slate-300 shadow-2xs'
                }`}
            >
              <div className="flex items-start justify-between w-full mb-3">
                <div className="flex items-center gap-2.5">
                  <div
                    className={`w-10 h-10 rounded-2xl flex items-center justify-center ${isSelected ? 'bg-white/20 text-white' : 'bg-blue-50 text-blue-600'
                      }`}
                  >
                    <Truck className="w-5 h-5" />
                  </div>
                  <div>
                    <span className="font-mono text-xs font-bold uppercase tracking-wider block">
                      {lorry.vehicleNumber}
                    </span>
                    <span className={`text-sm font-bold ${isSelected ? 'text-white' : 'text-slate-900'}`}>
                      {lorry.driverName}
                    </span>
                  </div>
                </div>
                <span
                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${isSelected
                      ? 'bg-white/20 text-white'
                      : 'bg-emerald-50 text-emerald-700 border border-emerald-200/60'
                    }`}
                >
                  {lorry.status}
                </span>
              </div>

              <div
                className={`pt-3 border-t text-xs space-y-1 ${isSelected ? 'border-white/20 text-blue-100' : 'border-slate-100 text-slate-500'
                  }`}
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <Compass className="w-3.5 h-3.5" />
                  <span>{lorry.route?.name || 'Unassigned Route'}</span>
                </div>
                <div className="flex items-center justify-between font-medium pt-1">
                  <span>Current Floating Stock:</span>
                  <span className={`font-bold ${isSelected ? 'text-white' : 'text-slate-800'}`}>
                    {floatingUnits} Units
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Main Form (full width — lorry status lives in the floating panels) */}
      <div>
        {/* Loading Sheet Entry Form */}
        <div className="bg-white rounded-3xl border border-slate-200/80 shadow-2xs p-6 space-y-5">
          <div className="border-b border-slate-100 pb-4">
            <div>
              <h2 className="text-base font-bold text-slate-900">
                Morning Stock Issue to {selectedLorry?.vehicleNumber}
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Route: {selectedLorry?.route?.name} • Driver: {selectedLorry?.driverName}
              </p>
            </div>
          </div>

          {/* Quick Product Search & Rapid-Add Bar */}
          <div className="relative">
            <div className="flex items-center gap-2 p-2 bg-blue-50/70 border border-blue-200/90 rounded-2xl shadow-2xs">
              <Search className="w-4 h-4 text-blue-600 ml-2 shrink-0" />
              <input
                type="text"
                value={quickSearch}
                onChange={(e) => setQuickSearch(e.target.value)}
                placeholder="Search available in-stock products (e.g. Bread, Bun, SKU)..."
                className="w-full bg-transparent text-xs sm:text-sm font-medium text-slate-900 placeholder-slate-400 focus:outline-none"
              />
              {quickSearch && (
                <button
                  type="button"
                  onClick={() => setQuickSearch('')}
                  className="p-1 text-slate-400 hover:text-slate-600 text-xs font-bold mr-1 cursor-pointer"
                >
                  ✕
                </button>
              )}
            </div>

            {/* Quick Search Autocomplete Suggestions */}
            {quickSearch.trim() && (
              <div className="absolute top-full left-0 right-0 mt-1 z-50 bg-white border border-slate-200 rounded-2xl shadow-xl max-h-64 overflow-y-auto divide-y divide-slate-100 animate-fadeIn">
                {quickSearchResults.length === 0 ? (
                  <div className="p-4 text-center text-xs text-slate-400 font-medium">
                    No in-stock products found matching "{quickSearch}"
                  </div>
                ) : (
                  quickSearchResults.map(prod => (
                    <button
                      key={prod.id}
                      type="button"
                      onClick={() => handleQuickAddProduct(prod)}
                      className="w-full text-left p-3 hover:bg-blue-50/70 flex items-center justify-between transition cursor-pointer"
                    >
                      <div className="min-w-0 pr-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-[10px] font-bold text-slate-500 bg-slate-100 px-1.5 py-0.2 rounded">
                            {prod.sku}
                          </span>
                          <span className="text-xs font-bold text-slate-900 truncate">
                            {prod.name}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                          Available: <strong className="text-slate-800">{prod.currentStock} {prod.unit}</strong> (paid)
                          {(prod.freeStock || 0) > 0 && (
                            <> • <strong className="text-emerald-700">{prod.freeStock} free</strong></>
                          )}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <span className="font-mono font-bold text-xs text-blue-600 block">
                          {formatMoney(prod.unitPrice)}
                        </span>
                        <span className="text-[10px] text-emerald-700 font-bold bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full inline-block mt-0.5">
                          + Add to Load
                        </span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>

          <form onSubmit={handleConfirmLoading} className="space-y-4">
            <div ref={dropdownContainerRef} className="space-y-3">
              {loadingRows.map((row, index) => {
                const selectedProd = warehouseProducts.find(p => p.id === row.productId);
                const isDropdownOpen = activeDropdownIndex === index;
                const rowQuery = rowSearchQueries[index] || '';
                const filteredRowProducts = getFilteredProductsForRow(rowQuery);

                return (
                  <div
                    key={index}
                    className="flex flex-col sm:flex-row sm:items-start gap-3 p-3.5 bg-slate-50 border border-slate-200/70 rounded-2xl relative"
                  >
                    {/* Searchable Product Selector */}
                    <div className="flex-1 w-full min-w-0 relative">
                      <label className="h-5 mb-1.5 flex items-center text-xs font-bold text-slate-500 uppercase tracking-wider whitespace-nowrap">
                        Product from Central Warehouse
                      </label>

                      {/* Combobox Button */}
                      <div
                        onClick={() => setActiveDropdownIndex(isDropdownOpen ? null : index)}
                        title={selectedProd ? selectedProd.name : undefined}
                        className={`w-full h-11 bg-white border rounded-xl px-3 text-sm flex items-center justify-between cursor-pointer transition shadow-2xs ${
                          isDropdownOpen
                            ? 'border-blue-500 ring-2 ring-blue-500/20'
                            : 'border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        {selectedProd ? (
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <span className="font-bold text-sm text-slate-900 truncate">
                              {selectedProd.name}
                            </span>
                            {!hasAvailableUnits(selectedProd) && (
                              <span className="text-[10px] font-bold px-1.5 py-0.2 rounded bg-rose-100 text-rose-700 shrink-0">
                                0 Available
                              </span>
                            )}
                          </div>
                        ) : (
                          <div className="flex items-center gap-2 text-slate-400">
                            <Search className="w-4 h-4 text-slate-400" />
                            <span className="text-xs sm:text-sm">Click to select available product...</span>
                          </div>
                        )}

                        <div className="flex items-center gap-1 shrink-0 ml-2">
                          {selectedProd && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                updateRow(index, 'productId', '');
                              }}
                              className="p-1 text-slate-400 hover:text-rose-500 rounded-lg hover:bg-slate-100 transition"
                              title="Clear product"
                            >
                              <X className="w-3.5 h-3.5" />
                            </button>
                          )}
                          <ChevronDown className={`w-4 h-4 text-slate-400 transition-transform ${isDropdownOpen ? 'rotate-180 text-blue-600' : ''}`} />
                        </div>
                      </div>

                      {/* Floating Dropdown Panel with Search Bar */}
                      {isDropdownOpen && (
                        <div className="absolute top-full left-0 right-0 mt-1.5 z-40 bg-white border border-slate-200 rounded-2xl shadow-2xl overflow-hidden animate-fadeIn">
                          {/* Search Input inside Dropdown */}
                          <div className="p-2.5 border-b border-slate-100 bg-slate-50 flex items-center gap-2">
                            <Search className="w-4 h-4 text-blue-600 shrink-0" />
                            <input
                              type="text"
                              autoFocus
                              value={rowQuery}
                              onChange={(e) => {
                                const val = e.target.value;
                                setRowSearchQueries(prev => ({ ...prev, [index]: val }));
                              }}
                              placeholder="Search available in-stock products..."
                              className="w-full bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-1 focus:ring-blue-500"
                            />
                            {rowQuery && (
                              <button
                                type="button"
                                onClick={() => setRowSearchQueries(prev => ({ ...prev, [index]: '' }))}
                                className="text-xs font-bold text-slate-400 hover:text-slate-600 p-1 cursor-pointer"
                              >
                                ✕
                              </button>
                            )}
                          </div>

                          {/* Filtered Product Options List */}
                          <div className="max-h-56 overflow-y-auto divide-y divide-slate-100">
                            {filteredRowProducts.length === 0 ? (
                              <div className="p-4 text-center text-xs text-slate-400 font-medium">
                                No available in-stock products found {rowQuery ? `matching "${rowQuery}"` : ''}
                              </div>
                            ) : (
                              filteredRowProducts.map((p) => {
                                const isChosen = p.id === row.productId;
                                return (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onClick={() => {
                                      handleProductSelect(index, p.id);
                                      setActiveDropdownIndex(null);
                                      setRowSearchQueries(prev => ({ ...prev, [index]: '' }));
                                    }}
                                    className={`w-full text-left px-3.5 py-2.5 flex items-center justify-between transition cursor-pointer ${
                                      isChosen ? 'bg-blue-50/80 font-bold' : 'hover:bg-slate-50'
                                    }`}
                                  >
                                    <div className="min-w-0 flex-1 pr-2">
                                      <div className="text-sm font-semibold text-slate-900 truncate" title={p.name}>
                                        {p.name}
                                      </div>
                                      <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                                        Warehouse: <span className="font-bold text-slate-800">{p.currentStock} {p.unit}</span> (paid)
                                        {(p.freeStock || 0) > 0 && (
                                          <> • <span className="font-bold text-emerald-700">{p.freeStock} free</span></>
                                        )}
                                      </div>
                                    </div>

                                    <div className="text-right shrink-0">
                                      <span className="font-mono font-bold text-xs text-blue-600 block">
                                        {formatMoney(p.unitPrice)}
                                      </span>
                                      {isChosen && (
                                        <span className="text-[10px] text-blue-600 font-bold">Selected ✓</span>
                                      )}
                                    </div>
                                  </button>
                                );
                              })
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Quantity to Load (Paid) */}
                    <div className="w-full sm:w-32 shrink-0">
                      <label className="h-5 mb-1.5 flex items-center text-xs font-bold text-slate-500 uppercase tracking-wider whitespace-nowrap">
                        Paid Qty
                      </label>
                      <QtyInput
                        unit={selectedProd?.unit}
                        disabled={!selectedProd || selectedProd.currentStock <= 0}
                        value={row.quantity}
                        onValueChange={(entered) => {
                          const maxVal = selectedProd ? Math.max(0, selectedProd.currentStock) : 9999;
                          updateRow(index, 'quantity', Math.min(entered, roundQ(maxVal)));
                        }}
                        placeholder="0"
                        className={`w-full h-11 border rounded-xl px-3 text-sm font-bold font-mono text-center focus:outline-none transition shadow-2xs [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${
                          !selectedProd || selectedProd.currentStock <= 0
                            ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
                            : 'bg-white text-slate-900 border-slate-200 focus:ring-2 focus:ring-blue-500'
                        }`}
                      />
                      {selectedProd && (
                        <p className={`mt-1 text-[10px] font-mono font-semibold text-center ${selectedProd.currentStock > 0 ? 'text-slate-500' : 'text-rose-500'}`}>
                          Max {roundQ(Math.max(0, selectedProd.currentStock))}
                        </p>
                      )}
                    </div>

                    {/* Free Issue to Load */}
                    <div className="w-full sm:w-32 shrink-0">
                      <label className="h-5 mb-1.5 flex items-center text-xs font-bold text-emerald-700 uppercase tracking-wider whitespace-nowrap">
                        +Free Qty
                      </label>
                      <QtyInput
                        unit={selectedProd?.unit}
                        disabled={!selectedProd || (selectedProd.freeStock || 0) <= 0}
                        value={row.freeQuantity}
                        onValueChange={(entered) => {
                          const maxVal = selectedProd ? Math.max(0, selectedProd.freeStock || 0) : 9999;
                          updateRow(index, 'freeQuantity', Math.min(entered, roundQ(maxVal)));
                        }}
                        placeholder="0"
                        title="Free issue stock to load (Cost: Rs. 0.00)"
                        className={`w-full h-11 border rounded-xl px-3 text-sm font-bold font-mono text-center focus:outline-none transition shadow-2xs [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none ${
                          !selectedProd || (selectedProd.freeStock || 0) <= 0
                            ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed'
                            : 'bg-emerald-50/60 text-emerald-900 border-emerald-300 focus:ring-2 focus:ring-emerald-500'
                        }`}
                      />
                      {selectedProd && (
                        <p className={`mt-1 text-[10px] font-mono font-semibold text-center ${(selectedProd.freeStock || 0) > 0 ? 'text-emerald-700' : 'text-slate-400'}`}>
                          Max {Math.max(0, selectedProd.freeStock || 0)}
                        </p>
                      )}
                    </div>

                    {/* Row Actions: Add & Remove (aligned with the input row) */}
                    <div className="flex items-center gap-2 self-end sm:self-start sm:mt-[26px] sm:h-11 shrink-0">
                      <button
                        type="button"
                        onClick={addRow}
                        className="w-8 h-8 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-600 flex items-center justify-center transition shadow-2xs border border-blue-200/60 cursor-pointer"
                        title="Add Product Line"
                      >
                        <Plus className="w-4 h-4 stroke-[2.5]" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeRow(index)}
                        className="w-8 h-8 rounded-xl hover:bg-rose-50 text-slate-400 hover:text-rose-500 flex items-center justify-center transition border border-transparent hover:border-rose-200/60 cursor-pointer"
                        title="Remove Line"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Notes */}
            <div>
              <label className="text-xs font-bold text-slate-600 block mb-1.5">
                Dispatch Notes / Loading Gate Pass Remarks
              </label>
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g. Standard morning load for Route 1 Colombo South"
                className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            {/* Summary & Dispatch Action */}
            <div className="pt-4 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="flex items-center gap-6">
                <div>
                  <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">
                    Total Units to Load
                  </span>
                  <span className="text-xl font-bold text-slate-900 font-mono">
                    {calculateTotalUnits()} Units
                  </span>
                </div>
                <div>
                  <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">
                    Estimated Stock Value
                  </span>
                  <span className="text-xl font-bold text-blue-600 font-mono">
                    {formatMoney(calculateTotalEstimatedValue())}
                  </span>
                </div>
              </div>

              <div className="flex items-center gap-2 w-full sm:w-auto">
                {hasDraft && (
                  <button
                    type="button"
                    onClick={handleClearLoadingForm}
                    className="px-4 py-3 rounded-2xl text-xs sm:text-sm font-semibold text-slate-500 hover:text-rose-600 hover:bg-rose-50 border border-slate-200 transition-colors flex items-center gap-1.5"
                    title="Clear current loading draft"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset</span>
                  </button>
                )}

                <button
                  type="submit"
                  disabled={submitting}
                  className="flex-1 sm:flex-initial px-6 py-3 bg-[#0071E3] hover:bg-blue-600 active:scale-[0.99] text-white text-xs font-bold rounded-2xl shadow-sm flex items-center justify-center gap-2 transition-all disabled:opacity-50"
                >
                  <PackageCheck className="w-4 h-4" />
                  <span>{submitting ? 'Transferring Stock...' : activeLoading ? `Add to Gate Pass ${activeLoading.loadingNumber}` : 'Confirm & Load Lorry'}</span>
                </button>
              </div>
            </div>
          </form>
        </div>

      </div>

      {/* Floating Info Panels (opened from the round buttons at bottom-right) */}
      {infoPanel && (
        <>
          <div
            className="fixed inset-0 z-40 bg-slate-900/10"
            onClick={() => setInfoPanel(null)}
            aria-hidden="true"
          />
          <div className="fixed z-50 right-4 sm:right-6 bottom-[13rem] md:bottom-[8.5rem] w-[min(420px,calc(100vw-2rem))] max-h-[calc(100vh-12rem)] overflow-y-auto rounded-3xl shadow-2xl animate-fadeIn">
          {/* Active Gate Pass status */}
          {infoPanel === 'loading' && (
          <div className="bg-white rounded-3xl border border-slate-200/80 p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <FileSpreadsheet className="w-4 h-4 text-blue-600" />
                <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                  Today's Active Loading
                </h3>
              </div>
              {activeLoading && (
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-blue-50 text-blue-700 border border-blue-200/60">
                    {activeLoading.status}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setPrintLoadingData(activeLoading);
                      setIsPrintModalOpen(true);
                    }}
                    className="flex items-center gap-1 px-2.5 py-1 text-xs font-bold text-blue-700 bg-blue-100/70 hover:bg-blue-200/80 rounded-lg transition cursor-pointer"
                    title="Print Morning Loading Sheet"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Print Sheet</span>
                  </button>
                </div>
              )}
            </div>

            {activeLoading ? (
              <div className="space-y-3">
                <div className="bg-slate-50 p-3 rounded-2xl space-y-1.5 text-xs">
                  <div className="flex justify-between text-slate-500 font-medium">
                    <span>Gate Pass #:</span>
                    <span className="font-mono font-bold text-slate-900">{activeLoading.loadingNumber}</span>
                  </div>
                  <div className="flex justify-between text-slate-500 font-medium">
                    <span>Loaded Units (This Lorry):</span>
                    <span className="font-bold text-slate-900">{activeLoading.totalLoadedItems}</span>
                  </div>
                  
                  {/* Total Units from all three lorries */}
                  <div className="flex justify-between items-center py-2 px-2.5 bg-blue-50/90 border border-blue-200/80 rounded-xl my-1.5 shadow-2xs">
                    <div className="flex items-center gap-1.5 text-blue-900 font-bold text-xs">
                      <Truck className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                      <span>Total Units (All 3 Lorries):</span>
                    </div>
                    <span className="font-mono font-bold text-blue-700 text-sm">
                      {lorries.reduce((acc, l) => {
                        const lLoaded = l.loadings?.[0]?.status !== 'SETTLED' ? (l.loadings?.[0]?.totalLoadedItems || 0) : 0;
                        const lFloating = l.lorryStocks?.reduce((sum, s) => roundQ(sum + s.quantity), 0) || 0;
                        return acc + (lLoaded > 0 ? lLoaded : lFloating);
                      }, 0)} Units
                    </span>
                  </div>

                  <div className="flex justify-between text-slate-500 font-medium">
                    <span>Sold via Bills:</span>
                    <span className="font-bold text-emerald-600">{activeLoading.totalSoldItems}</span>
                  </div>
                  <div className="flex justify-between text-slate-500 font-medium">
                    <span>Total Sales:</span>
                    <span className="font-bold text-blue-600">{formatMoney(activeLoading.totalSalesAmount)}</span>
                  </div>

                  {/* All 3 Lorries Units Breakdown */}
                  <div className="pt-2 border-t border-slate-200/70 mt-1 space-y-1">
                    <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                      All 3 Lorries Loaded Units:
                    </span>
                    <div className="grid grid-cols-3 gap-1.5">
                      {lorries.map((l) => {
                        const lLoaded = l.loadings?.[0]?.status !== 'SETTLED' ? (l.loadings?.[0]?.totalLoadedItems || 0) : 0;
                        const lFloating = l.lorryStocks?.reduce((sum, s) => roundQ(sum + s.quantity), 0) || 0;
                        const count = lLoaded > 0 ? lLoaded : lFloating;
                        const isCurrent = l.id === selectedLorryId;
                        return (
                          <div
                            key={l.id}
                            className={`p-1.5 rounded-lg text-center border text-[11px] ${
                              isCurrent
                                ? 'bg-blue-100/70 border-blue-300 font-bold text-blue-900 shadow-2xs'
                                : 'bg-white border-slate-200/70 text-slate-700'
                            }`}
                          >
                            <span className="font-mono text-[9px] block text-slate-400 truncate">{l.vehicleNumber}</span>
                            <span className="font-mono font-bold">{count} u</span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                  <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider block">
                    Loaded Items Breakdown:
                  </span>
                  {activeLoading.items.map((item) => (
                    <div
                      key={item.id}
                      className="flex items-center justify-between py-1.5 px-2 bg-white border border-slate-100 rounded-xl text-xs"
                    >
                      <span className="font-medium text-slate-800 truncate max-w-[130px]">
                        {item.product.name}
                      </span>
                      <div className="flex items-center gap-2 text-[11px] font-mono">
                        <span className="text-slate-500">{item.loadedQty} loaded</span>
                        <span className="text-emerald-600 font-bold">({item.soldQty} sold)</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ) : (
              <div className="text-center py-6 text-xs text-slate-400 space-y-3">
                <Boxes className="w-8 h-8 mx-auto text-slate-300" />
                <div>
                  <p className="font-medium text-slate-700">No active loading sheet for this lorry today.</p>
                  <p className="text-[11px] text-slate-400">Fill items above to dispatch this lorry.</p>
                </div>
                
                {/* Total across 3 lorries even if current lorry is empty */}
                <div className="bg-slate-50 p-3 rounded-2xl text-left border border-slate-100 space-y-1.5">
                  <div className="flex justify-between items-center text-xs">
                    <span className="font-bold text-slate-700 flex items-center gap-1.5">
                      <Truck className="w-3.5 h-3.5 text-blue-600" />
                      Total Units (All 3 Lorries):
                    </span>
                    <span className="font-mono font-bold text-blue-700">
                      {lorries.reduce((acc, l) => {
                        const lLoaded = l.loadings?.[0]?.status !== 'SETTLED' ? (l.loadings?.[0]?.totalLoadedItems || 0) : 0;
                        const lFloating = l.lorryStocks?.reduce((sum, s) => roundQ(sum + s.quantity), 0) || 0;
                        return acc + (lLoaded > 0 ? lLoaded : lFloating);
                      }, 0)} Units
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5 pt-1">
                    {lorries.map((l) => {
                      const lLoaded = l.loadings?.[0]?.status !== 'SETTLED' ? (l.loadings?.[0]?.totalLoadedItems || 0) : 0;
                      const lFloating = l.lorryStocks?.reduce((sum, s) => roundQ(sum + s.quantity), 0) || 0;
                      const count = lLoaded > 0 ? lLoaded : lFloating;
                      return (
                        <div key={l.id} className="bg-white p-1.5 rounded-lg border border-slate-200/70 text-center text-[11px]">
                          <span className="font-mono text-[9px] text-slate-400 block truncate">{l.vehicleNumber}</span>
                          <span className="font-mono font-bold text-slate-800">{count} u</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}
          </div>
          )}

          {/* Current Floating Inventory on Lorry */}
          {infoPanel === 'inventory' && (
          <div className="bg-white rounded-3xl border border-slate-200/80 p-5 space-y-3">
            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider flex items-center gap-2">
              <Truck className="w-4 h-4 text-emerald-600" />
              Floating Inventory Inside Lorry
            </h3>
            <div className="space-y-1.5 max-h-60 overflow-y-auto pr-1">
              {selectedLorry?.lorryStocks && selectedLorry.lorryStocks.length > 0 ? (
                selectedLorry.lorryStocks
                  .filter(s => s.quantity > 0)
                  .map((stock) => (
                    <div
                      key={stock.id}
                      className="flex items-center justify-between py-2 px-3 bg-slate-50 rounded-xl text-xs"
                    >
                      <div>
                        <span className="font-medium text-slate-800 block">{stock.product.name}</span>
                        <span className="font-mono text-[10px] text-slate-400">{stock.product.sku}</span>
                      </div>
                      <span className="font-mono font-bold text-slate-900 px-2 py-0.5 bg-white border border-slate-200 rounded-lg">
                        {stock.quantity} {stock.product.unit}
                      </span>
                    </div>
                  ))
              ) : (
                <div className="text-center py-6 text-xs text-slate-400">
                  Lorry has 0 floating inventory currently.
                </div>
              )}
            </div>
          </div>
          )}
          </div>
        </>
      )}

      {/* Floating round buttons (bottom-right) */}
      <div className="fixed z-50 right-4 sm:right-6 bottom-20 md:bottom-6 flex flex-col items-center gap-3 print:hidden">
        <button
          type="button"
          onClick={() => setInfoPanel(infoPanel === 'loading' ? null : 'loading')}
          title="Today's Active Loading"
          aria-label="Today's Active Loading"
          aria-pressed={infoPanel === 'loading'}
          className={`relative w-12 h-12 rounded-full flex items-center justify-center shadow-lg transition active:scale-95 cursor-pointer ${
            infoPanel === 'loading'
              ? 'bg-blue-700 text-white ring-4 ring-blue-200'
              : 'bg-blue-600 hover:bg-blue-700 text-white'
          }`}
        >
          {infoPanel === 'loading' ? <X className="w-5 h-5" /> : <FileSpreadsheet className="w-5 h-5" />}
          {activeLoading && infoPanel !== 'loading' && (
            <span className="absolute top-0.5 right-0.5 w-3 h-3 rounded-full bg-emerald-400 border-2 border-white" />
          )}
        </button>
        <button
          type="button"
          onClick={() => setInfoPanel(infoPanel === 'inventory' ? null : 'inventory')}
          title="Floating Inventory Inside Lorry"
          aria-label="Floating Inventory Inside Lorry"
          aria-pressed={infoPanel === 'inventory'}
          className={`relative w-12 h-12 rounded-full flex items-center justify-center shadow-lg transition active:scale-95 cursor-pointer ${
            infoPanel === 'inventory'
              ? 'bg-emerald-700 text-white ring-4 ring-emerald-200'
              : 'bg-emerald-600 hover:bg-emerald-700 text-white'
          }`}
        >
          {infoPanel === 'inventory' ? <X className="w-5 h-5" /> : <Truck className="w-5 h-5" />}
          {infoPanel !== 'inventory' && (selectedLorry?.lorryStocks?.filter(s => s.quantity > 0).length || 0) > 0 && (
            <span className="absolute -top-1 -right-1 min-w-[20px] h-5 px-1 rounded-full bg-white text-emerald-700 text-[10px] font-bold font-mono flex items-center justify-center border border-emerald-200 shadow-sm">
              {selectedLorry?.lorryStocks?.filter(s => s.quantity > 0).length}
            </span>
          )}
        </button>
      </div>

      {/* DUPLICATE ITEM CONFIRMATION POPUP */}
      {duplicateConfirm && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-5 sm:p-6 shadow-2xl border border-slate-100 space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0 border border-amber-200/60">
                <AlertTriangle className="w-5 h-5 stroke-[2.5]" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <span>Item Already in Loading List</span>
                  <InfoTooltip text="This product has already been added to a line item in this lorry loading." />
                </h3>
              </div>
            </div>

            <div className="bg-slate-50 border border-slate-200/80 rounded-2xl p-3.5 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{duplicateConfirm.product.name}</h4>
                  <p className="text-[10px] text-slate-500 font-mono">
                    SKU: {duplicateConfirm.product.sku}
                    {duplicateConfirm.product.category && ` • ${duplicateConfirm.product.category}`}
                  </p>
                </div>
                <span className="text-xs font-bold text-blue-600 font-mono">
                  {formatMoney(duplicateConfirm.product.unitPrice)}
                </span>
              </div>

              <div className="pt-2 border-t border-slate-200/70 flex items-center justify-between text-xs">
                <span className="text-slate-500">Already in Line #{duplicateConfirm.existingRowIndex + 1}:</span>
                <span className="font-bold text-amber-700 bg-amber-100/70 px-2 py-0.5 rounded-md font-mono">
                  {duplicateConfirm.existingQty} {duplicateConfirm.product.unit || 'units'}
                  {(duplicateConfirm.existingFreeQty || 0) > 0 && ` (+${duplicateConfirm.existingFreeQty} free)`}
                </span>
              </div>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed">
              <span className="font-bold text-slate-800">"{duplicateConfirm.product.name}"</span> is already entered in <span className="font-semibold text-slate-900">Line #{duplicateConfirm.existingRowIndex + 1}</span>. How would you like to proceed?
            </p>

            <div className="flex flex-col gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  const combinedQty = roundQ(duplicateConfirm.existingQty + duplicateConfirm.newQty);
                  const combinedFree = roundQ((duplicateConfirm.existingFreeQty || 0) + (duplicateConfirm.newFreeQty || 0));
                  updateRow(duplicateConfirm.existingRowIndex, 'quantity', combinedQty);
                  if (combinedFree > 0) {
                    updateRow(duplicateConfirm.existingRowIndex, 'freeQuantity', combinedFree);
                  }
                  if (!duplicateConfirm.isQuickAdd) {
                    if (loadingRows.length > 1) {
                      removeRow(duplicateConfirm.targetIndex);
                    } else {
                      updateRow(duplicateConfirm.targetIndex, 'productId', '');
                    }
                  }
                  setDuplicateConfirm(null);
                }}
                className="w-full py-2.5 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-xs font-bold text-white shadow-xs transition flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <span>
                  Combine into Line #{duplicateConfirm.existingRowIndex + 1}
                  {duplicateConfirm.newQty > 0 || (duplicateConfirm.newFreeQty || 0) > 0
                    ? ` (${duplicateConfirm.existingQty + duplicateConfirm.newQty} units)`
                    : ''}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  if (duplicateConfirm.isQuickAdd) {
                    if (duplicateConfirm.targetIndex < loadingRows.length) {
                      updateRow(duplicateConfirm.targetIndex, 'productId', duplicateConfirm.product.id);
                    } else {
                      setLoadingRows([...loadingRows, { productId: duplicateConfirm.product.id, quantity: 0, freeQuantity: 0 }]);
                    }
                  } else {
                    updateRow(duplicateConfirm.targetIndex, 'productId', duplicateConfirm.product.id);
                  }
                  setDuplicateConfirm(null);
                }}
                className="w-full py-2 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700 transition cursor-pointer"
              >
                Keep as a Separate Line Item
              </button>

              <button
                type="button"
                onClick={() => {
                  setDuplicateConfirm(null);
                }}
                className="w-full py-2 px-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-semibold text-slate-500 transition cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Printable Loading Sheet Modal */}
      <LorryLoadingPrintModal
        loading={printLoadingData}
        isOpen={isPrintModalOpen}
        onClose={() => setIsPrintModalOpen(false)}
        defaultFormat="80mm"
      />

      {/* On-Route Inter-Lorry Stock Transfer Modal */}
      <InterLorryTransferModal
        isOpen={isTransferModalOpen}
        onClose={() => setIsTransferModalOpen(false)}
        defaultFromLorryId={selectedLorryId}
        onSuccess={(transfer) => {
          setActiveTransferSlip(transfer);
          setIsTransferPrintModalOpen(true);
          loadData();
          if (selectedLorryId) fetchActiveLoading(selectedLorryId);
          setSuccessMessage(
            `Inter-lorry exchange recorded successfully (Voucher: ${transfer.transferNumber}). Lorry balances updated!`
          );
        }}
      />

      {/* Printable Transfer Slip Voucher Modal */}
      <InterLorryTransferPrintModal
        isOpen={isTransferPrintModalOpen}
        onClose={() => setIsTransferPrintModalOpen(false)}
        transfer={activeTransferSlip}
      />
    </div>
  );
};
