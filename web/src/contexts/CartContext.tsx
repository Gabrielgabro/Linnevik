'use client';

import { createContext, useContext, useState, useEffect, useRef, useCallback, ReactNode } from 'react';

type CartLine = {
    id: string;
    quantity: number;
    /** Beställningsreglerna servern validerar mot, så korgen kan stega rätt. */
    minimumOrderQuantity: number;
    orderIncrement: number;
    /** `null` när lagret inte följs — då finns inget tak. */
    availableQuantity: number | null;
    /** Varför raden inte går att köpa just nu (§5.2). Koderna är `CartRuleError`s. */
    problem: string | null;
    merchandise: {
        id: string;
        title: string;
        /** Variantens namn på engelska. Korgen bär båda språken (§5.6). */
        titleEn: string;
        price: { amount: string; currencyCode: string };
        product: {
            id: string;
            title: string;
            handle: string;
            titleEn: string;
            handleEn: string;
            featuredImage?: { url: string; altText?: string | null } | null;
        };
    };
};

type Cart = {
    id: string;
    checkoutUrl: string;
    totalQuantity: number;
    vatPercent: number;
    cost: {
        totalAmount: { amount: string; currencyCode: string };
        subtotalAmount: { amount: string; currencyCode: string };
        /** `null` när ingen fraktregel passar ordern (§4.12). */
        shippingAmount: { amount: string; currencyCode: string } | null;
        discountAmount: { amount: string; currencyCode: string };
        vatAmount: { amount: string; currencyCode: string };
    };
    /** Rabattkoden som räknats in i summan, och skälet om den angivna inte gäller. */
    discount: { code: string; freeShipping: boolean } | null;
    discountError: string | null;
    lines: { edges: { node: CartLine }[] };
} | null;

type CartContextType = {
    cart: Cart;
    isLoading: boolean;
    /** Line ids with an update/remove request currently in flight. */
    pendingLineIds: string[];
    /** Senaste felet från en korgändring, redan översatt av servern. */
    error: string | null;
    clearError: () => void;
    /**
     * Korgen finns men gick inte att läsa. Ett nätfel är inte en tom korg:
     * sidan ska säga det och låta kunden försöka igen.
     */
    loadFailed: boolean;
    /** Koden kunden har angett. Räknas in i korgens summa av servern. */
    discountCode: string;
    applyDiscountCode: (code: string) => Promise<void>;
    isOwnedCommerce: true;
    addItem: (variantId: string, quantity: number) => Promise<void>;
    updateItem: (lineId: string, quantity: number) => Promise<void>;
    removeItem: (lineId: string) => Promise<void>;
    refreshCart: () => Promise<void>;
};

/**
 * Räknar om summorna från raderna efter en optimistisk ändring så att
 * sammanfattningen uppdateras direkt. Frakten och rabatten står kvar som de
 * var; nästa svar från servern skriver över allt med exakta belopp.
 */
function recostCart(current: NonNullable<Cart>): NonNullable<Cart> {
    const subtotal = current.lines.edges.reduce(
        (sum, { node }) => sum + parseFloat(node.merchandise.price.amount) * node.quantity,
        0,
    );
    const net = Math.max(
        0,
        subtotal - parseFloat(current.cost.discountAmount.amount) + parseFloat(current.cost.shippingAmount?.amount ?? '0'),
    );
    const vat = net * (current.vatPercent / 100);
    return {
        ...current,
        totalQuantity: current.lines.edges.reduce((sum, { node }) => sum + node.quantity, 0),
        cost: {
            ...current.cost,
            subtotalAmount: { ...current.cost.subtotalAmount, amount: subtotal.toFixed(2) },
            vatAmount: { ...current.cost.vatAmount, amount: vat.toFixed(2) },
            totalAmount: { ...current.cost.totalAmount, amount: (net + vat).toFixed(2) },
        },
    };
}

const CartContext = createContext<CartContextType | undefined>(undefined);

const OWNED_CART_STORAGE_KEY = 'linnevik_cart_id';

type OwnedCartLine = {
    id: number;
    variantId: number;
    quantity: number;
    sku: string;
    productHandle: string;
    productTitle: string;
    variantTitle: Array<{ name: string; value: string }>;
    productHandleEn: string;
    productTitleEn: string;
    variantTitleEn: Array<{ name: string; value: string }>;
    problem: string | null;
    unitAmountMinor: number;
    currency: string;
    imageUrl: string | null;
    imageAlt: string | null;
    minimumOrderQuantity: number;
    orderIncrement: number;
    availableQuantity: number | null;
};

type OwnedCart = {
    id: string;
    currency: string;
    lines: OwnedCartLine[];
    subtotalMinor: number;
    totalMinor: number;
    vatMinor: number;
    totalIncVatMinor: number;
    vatPercent: number;
    shippingMinor: number | null;
    discount: { code: string; amountMinor: number; freeShipping: boolean } | null;
    discountError: string | null;
};

function money(minor: number, currency: string) {
    return { amount: (minor / 100).toFixed(2), currencyCode: currency.toUpperCase() };
}

function variantLabel(options: Array<{ name: string; value: string }>): string {
    return options.length ? options.map(option => option.value).join(' / ') : 'Default Title';
}

/**
 * Reshapes the owned cart API's response into the same `Cart` contract the
 * storefront already speaks (a retained compatibility shape). Keeps
 * Header, CartClient, ProductForm etc. unaware of which backend answered.
 */
function adaptOwnedCart(owned: OwnedCart): Cart {
    return {
        id: owned.id,
        checkoutUrl: '',
        totalQuantity: owned.lines.reduce((sum, line) => sum + line.quantity, 0),
        vatPercent: owned.vatPercent ?? 0,
        cost: {
            // Totalen är det kassan tar: varor minus rabatt plus frakt, med
            // moms. Servern räknar den med samma regler som ordern (§4.3).
            totalAmount: money(owned.totalIncVatMinor, owned.currency),
            subtotalAmount: money(owned.subtotalMinor, owned.currency),
            shippingAmount: owned.shippingMinor === null ? null : money(owned.shippingMinor ?? 0, owned.currency),
            discountAmount: money(owned.discount?.amountMinor ?? 0, owned.currency),
            vatAmount: money(owned.vatMinor, owned.currency),
        },
        discount: owned.discount ? { code: owned.discount.code, freeShipping: owned.discount.freeShipping } : null,
        discountError: owned.discountError ?? null,
        lines: {
            edges: owned.lines.map(line => ({
                node: {
                    id: String(line.id),
                    quantity: line.quantity,
                    minimumOrderQuantity: line.minimumOrderQuantity ?? 1,
                    orderIncrement: line.orderIncrement ?? 1,
                    availableQuantity: line.availableQuantity ?? null,
                    problem: line.problem ?? null,
                    merchandise: {
                        id: String(line.variantId),
                        title: variantLabel(line.variantTitle),
                        titleEn: variantLabel(line.variantTitleEn ?? line.variantTitle),
                        price: money(line.unitAmountMinor, line.currency),
                        product: {
                            id: line.sku,
                            title: line.productTitle,
                            handle: line.productHandle,
                            titleEn: line.productTitleEn ?? line.productTitle,
                            handleEn: line.productHandleEn ?? line.productHandle,
                            featuredImage: line.imageUrl ? { url: line.imageUrl, altText: line.imageAlt } : null,
                        },
                    },
                },
            })),
        },
    };
}

/** Ett fel från korgens API, med status och kod så att sidan kan säga vad som hände. */
export class CartRequestError extends Error {
    constructor(message: string, readonly status: number, readonly code: string | null) {
        super(message);
    }
}

function cartRequestError(data: { error?: unknown; code?: unknown }, status: number): CartRequestError {
    return new CartRequestError(
        typeof data.error === 'string' && data.error ? data.error : 'Kunde inte lägga till varan.',
        status,
        typeof data.code === 'string' ? data.code : null
    );
}

export function CartProvider({ children }: { children: ReactNode }) {
    const [cart, setCart] = useState<Cart>(null);
    // Starts true so the cart page renders its loading state instead of
    // flashing "your cart is empty" before the stored cart has been fetched.
    const [isLoading, setIsLoading] = useState(true);
    const [pendingLineIds, setPendingLineIds] = useState<string[]>([]);
    const [error, setError] = useState<string | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [discountCode, setDiscountCode] = useState('');
    // Refen är kodens sanning för anropen: ett anrop som startar i samma
    // andetag som `applyDiscountCode` ska redan bära den nya koden.
    const discountRef = useRef('');

    const storageKey = OWNED_CART_STORAGE_KEY;

    /** Korgens adress, med rabattkoden så att servern räknar in den i summan. */
    const cartUrl = (cartId: string, path = '') => {
        const code = discountRef.current.trim();
        return `/api/store/cart/${cartId}${path}${code ? `?discountCode=${encodeURIComponent(code)}` : ''}`;
    };

    const beginLine = (lineId: string) =>
        setPendingLineIds(current => (current.includes(lineId) ? current : [...current, lineId]));
    const endLine = (lineId: string) =>
        setPendingLineIds(current => current.filter(id => id !== lineId));
    const clearError = useCallback(() => setError(null), []);

    // Servern skyddar korgen med ett versionslås: två ändringar som skickas
    // samtidigt läser samma version och den ena nekas med 409. Alla ändringar
    // körs därför i en kö, en i taget, så snabba klick aldrig krockar med
    // varandra. Kön ligger i en ref eftersom den överlever omritningar.
    const mutationQueue = useRef<Promise<unknown>>(Promise.resolve());

    // Kön kör uppgifter som köades innan den senaste omritningen, så deras
    // stängning kan peka på en gammal korg. Refen är därför korgens sanning
    // för kön och skrivs i samma andetag som tillståndet: en uppgift kan
    // starta i samma mikrotask som den föregåendes `setCart`, alltså innan
    // React hunnit rita om, och måste ändå se det senaste svaret.
    const latestCart = useRef<Cart>(null);

    const applyCart = useCallback((next: Cart) => {
        latestCart.current = next;
        setCart(next);
    }, []);

    function enqueue<T>(task: () => Promise<T>): Promise<T> {
        const next = mutationQueue.current.then(task, task);
        // Kedjan får aldrig fastna i ett avvisat löfte — felet hanteras i
        // uppgiften själv, det här håller bara kön vid liv.
        mutationQueue.current = next.catch(() => undefined);
        return next;
    }

    /** En korg som hunnit gå ut eller checkats ut kommer aldrig tillbaka. */
    function forgetStaleCart() {
        localStorage.removeItem(storageKey);
        applyCart(null);
    }

    /**
     * Läser korgen från servern. 404 betyder att korgen är borta för gott och
     * glöms. Allt annat som inte är ett svar med en korg är ett läsfel: id:t
     * behålls, och `loadFailed` låter sidan säga det i stället för att visa
     * en tom korg över varor som ligger kvar (stresstest 2026-11-28).
     */
    const refreshCart = async () => {
        const cartId = latestCart.current?.id || localStorage.getItem(storageKey);
        if (!cartId) return;

        try {
            const response = await fetch(cartUrl(cartId));
            if (response.ok) {
                const data = await response.json();
                applyCart(adaptOwnedCart(data.cart));
                setLoadFailed(false);
            } else if (response.status === 404) {
                forgetStaleCart();
                setLoadFailed(false);
            } else {
                console.error('Failed to load cart:', await response.text());
                setLoadFailed(true);
            }
        } catch (caught) {
            console.error('Failed to load cart:', caught);
            setLoadFailed(true);
        }
    };

    useEffect(() => {
        refreshCart().finally(() => setIsLoading(false));
        // Körs en gång: lagringsnyckeln är konstant och `refreshCart` läser
        // bara refar och localStorage.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const applyDiscountCode = async (code: string) => {
        discountRef.current = code;
        setDiscountCode(code);
        await enqueue(refreshCart);
    };

    const addItem = (variantId: string, quantity: number) =>
        enqueue(async () => {
            setIsLoading(true);
            setError(null);
            try {
                if (!variantId.startsWith('linnevik:')) throw new Error('Invalid owned cart variant');
                // Två försök: en korg som gått ut eller checkats ut glöms av
                // refreshCart, och då läggs varan i en ny korg i stället för
                // att klicket går förlorat.
                for (let attempt = 0; ; attempt += 1) {
                    let id: string | null = latestCart.current?.id || localStorage.getItem(storageKey);
                    if (!id) {
                        const createResponse = await fetch('/api/store/cart', {
                            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
                        });
                        const createData = await createResponse.json().catch(() => ({}));
                        if (!createResponse.ok) throw cartRequestError(createData, createResponse.status);
                        id = createData.cart?.id ?? null;
                        if (id) localStorage.setItem(storageKey, id);
                    }
                    if (!id) throw new Error('Kunde inte lägga till varan.');
                    const response = await fetch(cartUrl(id, '/items'), {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            variantId: Number(variantId.slice('linnevik:'.length)), quantity,
                        }),
                    });
                    const data = await response.json().catch(() => ({}));
                    if (response.status === 404 || response.status === 409) {
                        // Korgen kan ha gått ut, checkats ut eller ändrats i en
                        // annan flik. Vad som gäller vet bara servern, så vi läser
                        // om den — `refreshCart` glömmer korgen om den är borta.
                        await refreshCart();
                        if (attempt === 0 && !latestCart.current?.id && !localStorage.getItem(storageKey)) continue;
                    }
                    if (!response.ok) throw cartRequestError(data, response.status);
                    applyCart(adaptOwnedCart(data.cart));
                    return;
                }
            } catch (caught) {
                console.error('Failed to add item:', caught);
                setError(caught instanceof Error ? caught.message : 'Kunde inte lägga till varan.');
                throw caught;
            } finally {
                setIsLoading(false);
            }
        });

    /**
     * Ändringar på en rad läggs på direkt i gränssnittet och rullas tillbaka
     * om servern nekar. De rör aldrig den globala `isLoading`-flaggan: korgsidan
     * visar en helsidesladdning när den är satt, vilket skulle plocka bort
     * raden — och knappen mitt i klicket. I stället markeras raden som pågående.
     */
    function mutateLine(
        lineId: string,
        optimistic: (current: NonNullable<Cart>) => NonNullable<Cart>,
        request: (cartId: string, line: CartLine) => Promise<Response>,
        fallbackMessage: string,
    ) {
        return enqueue(async () => {
            // Läses ur kön, inte ur stängningen: en tidigare ändring i kön kan
            // redan ha bytt ut korgen sedan klicket gjordes.
            const previous = latestCart.current;
            if (!previous?.id) return;
            const line = previous.lines.edges.find(edge => edge.node.id === lineId)?.node;
            if (!line) return;

            setError(null);
            applyCart(recostCart(optimistic(previous)));
            beginLine(lineId);
            try {
                const response = await request(previous.id, line);
                const data = await response.json().catch(() => ({}));
                if (!response.ok) {
                    // 404 kan lika gärna betyda att raden redan är borta som
                    // att korgen är det, och 409 att en annan flik hann före.
                    // Servern är enda källan — läs om i stället för att gissa.
                    if (response.status === 404 || response.status === 409) {
                        setError(data.error || fallbackMessage);
                        await refreshCart();
                        return;
                    }
                    throw new Error(data.error || fallbackMessage);
                }
                applyCart(adaptOwnedCart(data.cart));
            } catch (caught) {
                console.error('Cart mutation failed:', caught);
                setError(caught instanceof Error ? caught.message : fallbackMessage);
                applyCart(previous);
            } finally {
                endLine(lineId);
            }
        });
    }

    const updateItem = (lineId: string, quantity: number) =>
        mutateLine(
            lineId,
            current => ({
                ...current,
                lines: {
                    edges: current.lines.edges.map(edge =>
                        edge.node.id === lineId ? { node: { ...edge.node, quantity } } : edge,
                    ),
                },
            }),
            // `expectedQuantity` är antalet raden hade när klicket kördes. En
            // annan flik som hunnit ändra raden ger 409 i stället för att det
            // ena klicket tyst försvinner.
            (cartId, line) =>
                fetch(cartUrl(cartId, `/items/${lineId}`), {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ quantity, expectedQuantity: line.quantity }),
                }),
            'Antalet kunde inte uppdateras.',
        );

    const removeItem = (lineId: string) =>
        mutateLine(
            lineId,
            current => ({
                ...current,
                lines: { edges: current.lines.edges.filter(edge => edge.node.id !== lineId) },
            }),
            cartId => fetch(cartUrl(cartId, `/items/${lineId}`), { method: 'DELETE' }),
            'Varan kunde inte tas bort.',
        );

    return (
        <CartContext.Provider
            value={{
                cart,
                isLoading,
                pendingLineIds,
                error,
                clearError,
                loadFailed,
                discountCode,
                applyDiscountCode,
                isOwnedCommerce: true,
                addItem,
                updateItem,
                removeItem,
                refreshCart,
            }}
        >
            {children}
        </CartContext.Provider>
    );
}

export function useCart() {
    const context = useContext(CartContext);
    if (!context) {
        throw new Error('useCart must be used within CartProvider');
    }
    return context;
}
