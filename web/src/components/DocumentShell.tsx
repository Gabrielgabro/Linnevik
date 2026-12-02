import localFont from "next/font/local";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { Analytics } from "@vercel/analytics/next";
import { CartProvider } from "@/contexts/CartContext";
import GoogleAnalytics from "@/components/GoogleAnalytics";
import VisitLogger from "@/components/VisitLogger";

// Typsnitten ligger i repot (src/fonts, OFL) i stället för att hämtas från
// Google vid bygget. Hämtningen fällde bygget på Vercel 2026-12-02.

// Serif font for headings - elegant and refined
const libreBaskerville = localFont({
    variable: "--font-heading",
    src: [
        { path: "../fonts/libre-baskerville-latin-400-normal.woff2", weight: "400", style: "normal" },
        { path: "../fonts/libre-baskerville-latin-700-normal.woff2", weight: "700", style: "normal" },
    ],
    display: "swap",
});

// Sans-serif font for body text - clean and readable
const inter = localFont({
    variable: "--font-body",
    src: "../fonts/inter-latin-wght-normal.woff2",
    weight: "100 900",
    display: "swap",
});

/**
 * `<html>` och `<body>` för sajtens två rot-layouter: butiken under
 * `app/[locale]` och adminvyn under `app/admin`.
 *
 * Förr fanns en enda rot-layout i `app/layout.tsx`. Den visste inte vilket
 * språk sidan hade och läste därför `headers()`, där proxyn hade lagt språket.
 * Det gjorde varje sida på sajten dynamisk, så ingenting kunde cachas. Nu får
 * butikens rot-layout språket ur URL:en (`[locale]`), och då kan de publika
 * sidorna förrenderas.
 */
export default function DocumentShell({
    lang,
    children,
}: {
    lang: string;
    children: React.ReactNode;
}) {
    return (
        <html lang={lang} dir="ltr" suppressHydrationWarning>
            <body className={`${libreBaskerville.variable} ${inter.variable}`}>
                <CartProvider>
                    {children}
                </CartProvider>
                <SpeedInsights />
                <Analytics />
                <GoogleAnalytics />
                <VisitLogger />
            </body>
        </html>
    );
}
