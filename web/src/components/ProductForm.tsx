'use client';

import { useMemo, useState } from 'react';
import { CartRequestError, useCart } from '@/contexts/CartContext';
import { useTranslation } from '@/contexts/LocaleContext';
import { LocaleLink } from '@/components/LocaleLink';
import PricingTiersTable from '@/components/PricingTiersTable';
import {
    DEFAULT_PRICING_CONFIG,
    priceLine,
    type PricingConfig,
} from '@/lib/pricingRules';
import { highestQuantity, snapQuantity } from '@/lib/cartQuantity';
import { MAX_LINE_QUANTITY } from '@/lib/cartRules';

type Variant = {
    id: string;
    availableForSale: boolean;
    soldOut?: boolean;
    price: { amount: string; currencyCode: string };
    selectedOptions: { name: string; value: string }[];
    sku?: string | null;
    minimumOrderQuantity?: number | null;
    orderIncrement?: number | null;
    /** Säljbart lager, eller `null` utan lagerföring. */
    availableQuantity?: number | null;
};

export default function ProductForm({
    options,
    variants,
    moq,
    packSize,
    hasMTOTag = false,
    productId,
    pricingConfig,
}: {
    options: { name: string; values: string[] }[];
    variants: Variant[];
    moq?: number | null;
    packSize?: number | null;
    /**
     * Beställningsvara (§2.1): går inte att sälja styckvis — bara prov och en
     * prisuppskattning efter antal, aldrig en köpknapp. `cartDb.ts`
     * (`requireVariant`) spärrar samma sak i korgen, så det här är bara UI:t
     * som matchar vad servern ändå skulle neka.
     */
    hasMTOTag?: boolean;
    productId?: string;
    /**
     * Prislogiken servern räknar med. Skickas med av produktsidan så att den
     * här förhandsvisningen och kassan alltid går efter samma regler; `null`
     * betyder att logiken kräver landad kostnad och därför inte får räknas i
     * webbläsaren (se isClientComputable).
     */
    pricingConfig?: PricingConfig | null;
}) {
    const { addItem, isLoading, cart } = useCart();
    const { t, locale } = useTranslation();

    // Use locale-appropriate number formatting
    const numberLocale = locale === 'sv' ? 'sv-SE' : 'en-US';
    const formatNumber = (num: number) => num.toLocaleString(numberLocale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

    const initial = useMemo(() => {
        const obj: Record<string, string> = {};
        options.forEach(o => { obj[o.name] = o.values[0]; });
        return obj;
    }, [options]);
    const [selected, setSelected] = useState<Record<string, string>>(initial);
    // Utan konfiguration visas listpriset rakt av: hellre inget volympris än
    // ett som kassan inte tänker hålla.
    const config = pricingConfig === undefined ? DEFAULT_PRICING_CONFIG : pricingConfig;
    // For MTO products, start quantity at minimum order quantity
    const minQty = hasMTOTag ? (config?.minimumOrderQuantity ?? 1) : (moq || 1);
    const [qtyInput, setQtyInput] = useState<string>(String(minQty));
    const qty = Number(qtyInput) || 0;
    const [addingToCart, setAddingToCart] = useState(false);
    const [addError, setAddError] = useState<string | null>(null);

    const active = useMemo(() => {
        return variants.find(v =>
            v.selectedOptions.every(so => selected[so.name] === so.value)
        );
    }, [variants, selected]);

    const unitPrice = active?.price?.amount ? Number(active.price.amount) : 0;
    // Samma trappa som servern, och den valda variantens regler: korgen prövar
    // per variant. Förr rundades antalet med produktens strängaste regler, och
    // servern kunde då vägra antalet för en annan variant (plan.md, H12).
    const variantMinQty = hasMTOTag ? minQty : (active?.minimumOrderQuantity || moq || 1);
    const variantStep = hasMTOTag ? (packSize || 1) : (active?.orderIncrement || packSize || 1);
    const snapped = snapQuantity(qty, { minimumOrderQuantity: variantMinQty, orderIncrement: variantStep });
    // Taket servern håller (§5.3, §5.4): det säljbara lagret och 10 000 per
    // rad, minus det som redan ligger i korgen, eftersom "Lägg i varukorgen"
    // lägger till. Förr gick 301 att skicka när 300 fanns, och servern sa nej.
    const inCart = cart?.lines.edges.find(({ node }) => `linnevik:${node.merchandise.id}` === active?.id)?.node.quantity ?? 0;
    const maxUnits = hasMTOTag
        ? null
        : highestQuantity({
            minimumOrderQuantity: variantMinQty,
            orderIncrement: variantStep,
            availableQuantity: Math.min(active?.availableQuantity ?? MAX_LINE_QUANTITY, MAX_LINE_QUANTITY) - inCart,
        });
    const overLimit = !hasMTOTag && (maxUnits === null || snapped > maxUnits);
    const totalUnits = maxUnits !== null && snapped > maxUnits ? maxUnits : snapped;

    // Samma funktion som servern prissätter korgen och kassan med. Priset
    // räknas i ören för att undgå flyttalsdrift och visas i kronor.
    const mtoPrice = useMemo(() => {
        if (!config || !hasMTOTag || unitPrice === 0) return null;
        const result = priceLine(config, {
            listPriceMinor: Math.round(unitPrice * 100),
            quantity: qty,
            isMto: true,
        });
        return {
            quantity: result.quantity,
            unitPrice: result.unitAmountMinor / 100,
            discountPercent: result.discountPercent,
        };
    }, [config, qty, unitPrice, hasMTOTag]);

    const effectiveQty = mtoPrice?.quantity || Math.max(qty, minQty);
    const currentTier = mtoPrice ? { discountPercent: mtoPrice.discountPercent } : null;
    const mtoUnitPrice = mtoPrice?.unitPrice ?? unitPrice;

    const handleAddToCart = async () => {
        if (!active?.id) return;

        setAddingToCart(true);
        setAddError(null);
        try {
            await addItem(active.id, totalUnits);
        } catch (error) {
            // Förr sades ingenting: knappen slog bara tillbaka (plan.md, H2).
            // Korgens regelfel namnger varan och vad som är fel, men bara på
            // svenska; på engelska visas en allmän rad.
            const status = error instanceof CartRequestError ? error.status : 0;
            setAddError(
                status === 503
                    ? t.product.storeClosed
                    : locale === 'sv' && error instanceof CartRequestError && status !== 500
                        ? error.message
                        : t.product.addToCartFailed
            );
        } finally {
            setAddingToCart(false);
        }
    };

    return (
        <div className="space-y-8">
            {/* Artikelnumret för den valda varianten, inte den första (§1.8). */}
            {active?.sku && <p className="-mt-6 text-sm text-secondary">SKU: {active.sku}</p>}

            {/* Price display */}
            {active?.price && (
                <div className="pb-6 border-b border-[#E7EDF1] dark:border-[#374151]">
                    <div className="flex items-baseline gap-2 flex-wrap">
                        <span className="text-3xl font-semibold text-primary">
                            {formatNumber(hasMTOTag ? mtoUnitPrice : unitPrice)} {active.price.currencyCode}
                        </span>
                        <span className="text-sm text-secondary">{t.product.perUnit} ({t.product.excludingVat})</span>
                        {hasMTOTag && currentTier && currentTier.discountPercent > 0 && (
                            <span className="text-sm font-medium text-[#0B3D2E] dark:text-[#379E7D]">
                                -{currentTier.discountPercent}% {t.product.volumeDiscount}
                            </span>
                        )}
                    </div>
                    {hasMTOTag && (
                        <p className="text-xs text-secondary mt-2">
                            {t.product.priceNote.replace('{quantity}', String(effectiveQty))}
                        </p>
                    )}
                </div>
            )}

            {/* Priser per volym — bara för beställningsvaror */}
            {hasMTOTag && config && active?.price && (
                <PricingTiersTable
                    config={config}
                    listPriceMinor={Math.round(unitPrice * 100)}
                    currency={active.price.currencyCode}
                    title={t.product.pricingTableTitle}
                    fromLabel={t.product.pricingTableFrom}
                    unitsLabel={t.product.pricingTableUnits}
                    unitPriceLabel={t.product.pricingTableUnitPrice}
                    savingsLabel={t.product.pricingTableSavings}
                />
            )}

            {/* Options */}
            {options.map(opt => (
                <div key={opt.name} className="space-y-3">
                    <label className="block text-sm font-medium text-primary uppercase tracking-wide">{opt.name}</label>
                    <div className="flex flex-wrap gap-2">
                        {opt.values.map(v => {
                            const activeVal = selected[opt.name] === v;
                            return (
                                <button
                                    key={v}
                                    type="button"
                                    onClick={() => setSelected(s => ({ ...s, [opt.name]: v }))}
                                    className={`px-5 py-2.5 rounded-none text-sm font-medium transition-all duration-200 ${activeVal
                                        ? 'bg-[#0B3D2E] text-white border-2 border-[#0B3D2E] dark:bg-[#145C45] dark:border-[#145C45]'
                                        : 'bg-transparent text-primary border-2 border-[#E7EDF1] dark:border-[#374151] hover:border-[#0B3D2E] dark:hover:border-[#145C45]'
                                        }`}
                                >
                                    {v}
                                </button>
                            );
                        })}
                    </div>
                </div>
            ))}

            {/* Quantity */}
            <div className="space-y-3">
                <label className="block text-sm font-medium text-primary uppercase tracking-wide">
                    {t.product.quantityLabel} {variantStep > 1 ? `(${t.product.packOf.replace('{size}', String(variantStep))})` : ''}
                </label>
                <input
                    type="number"
                    min={variantMinQty}
                    max={maxUnits ?? undefined}
                    step={variantStep}
                    value={qtyInput}
                    onChange={e => setQtyInput(e.target.value)}
                    onBlur={() => {
                        const num = Number(qtyInput) || variantMinQty;
                        setQtyInput(String(Math.min(Math.max(variantMinQty, num), maxUnits ?? Infinity)));
                    }}
                    className="w-full px-4 py-3 rounded-none border-2 border-[#E7EDF1] dark:border-[#374151] bg-transparent text-primary focus:outline-none focus:border-[#0B3D2E] dark:focus:border-[#145C45] transition-colors"
                />
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-secondary">
                    {hasMTOTag ? (
                        <span>{t.product.mtoMinOrder.replace('{quantity}', String(config?.minimumOrderQuantity ?? minQty))}</span>
                    ) : (
                        variantMinQty > 1 && <span>{t.product.minOrder.replace('{quantity}', String(variantMinQty))}</span>
                    )}
                    {overLimit && active?.availableForSale && (
                        <span className="text-amber-700 dark:text-amber-500">
                            {maxUnits === null
                                ? t.product.allInCart
                                : t.product.maxOrder.replace('{quantity}', String(maxUnits))}
                        </span>
                    )}
                    {qty !== totalUnits && (hasMTOTag || maxUnits !== null) && (
                        <span>{t.product.adjustedTo.replace('{quantity}', String(totalUnits))}</span>
                    )}
                </div>
            </div>

            {/* Beställningsvaror går via prov och offert, aldrig korgen (§2.1). */}
            {hasMTOTag && productId ? (
                <LocaleLink
                    href={`/samples?preselect=${encodeURIComponent(productId)}&variant=${encodeURIComponent(active?.selectedOptions.map(o => o.value).join(' / ') || '')}`}
                    className="w-full inline-flex items-center justify-center gap-2 bg-[#0B3D2E] hover:bg-[#145C45] text-white px-8 py-4 rounded-none font-semibold transition-all duration-200 shadow-lg hover:shadow-xl dark:bg-[#145C45] dark:hover:bg-[#1E755C]"
                >
                    <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                    </svg>
                    {t.product.orderSample}
                </LocaleLink>
            ) : null}
            {hasMTOTag && (
                <p className="text-xs text-secondary -mt-4">{t.product.sampleOnlyNote}</p>
            )}
            {!hasMTOTag && (
                <button
                    type="button"
                    disabled={!active?.availableForSale || maxUnits === null || addingToCart || isLoading}
                    onClick={handleAddToCart}
                    className="w-full bg-[#0B3D2E] hover:bg-[#145C45] text-white px-8 py-4 rounded-none font-semibold transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed shadow-lg hover:shadow-xl dark:bg-[#145C45] dark:hover:bg-[#1E755C]"
                >
                    {/* En avstängd knapp utan förklaring läser som ett fel på
                        sajten. Säg i stället att varianten inte går att
                        beställa. */}
                    {!active?.availableForSale
                        ? active?.soldOut ? t.product.soldOut : t.product.unavailable
                        : addingToCart
                            ? t.product.addingToCart
                            : t.product.addToCart}
                </button>
            )}
            {addError && (
                <p role="alert" className="-mt-4 text-sm text-red-700 dark:text-red-400">{addError}</p>
            )}

            {/* Total Price Summary for MTO */}
            {hasMTOTag && active?.price && effectiveQty > 0 && (
                <div className="p-5 bg-[#F3EDE4] dark:bg-[#1f2937] border border-[#EBDCCB] dark:border-[#374151]">
                    <div className="flex items-center justify-between mb-3">
                        <span className="text-sm font-medium text-primary uppercase tracking-wide">{t.product.priceEstimate}</span>
                        {currentTier && currentTier.discountPercent > 0 && (
                            <span className="text-xs font-medium px-2 py-1 bg-[#0B3D2E] text-white dark:bg-[#145C45]">
                                -{currentTier.discountPercent}% {t.product.discount}
                            </span>
                        )}
                    </div>
                    <div className="space-y-2 text-sm text-secondary">
                        <div className="flex justify-between">
                            <span>{effectiveQty} × {formatNumber(mtoUnitPrice)} {active.price.currencyCode}</span>
                        </div>
                    </div>
                    <div className="mt-3 pt-3 border-t border-[#EBDCCB] dark:border-[#374151] flex items-baseline justify-between">
                        <span className="text-sm font-medium text-primary">{t.product.total}</span>
                        <span className="text-2xl font-bold text-[#0B3D2E] dark:text-[#379E7D]">
                            {formatNumber(mtoUnitPrice * effectiveQty)} {active.price.currencyCode}
                        </span>
                    </div>
                    <p className="text-xs text-secondary mt-2">{t.product.finalPriceNote}</p>
                </div>
            )}
        </div>
    );
}
