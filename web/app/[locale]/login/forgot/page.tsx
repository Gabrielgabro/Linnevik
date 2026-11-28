import { redirect } from 'next/navigation';

/**
 * Det finns inga lösenord (§12.1). Inloggningssidan skickar en länk, så en
 * gammal länk hit skickas dit, som /account/activate och /account/reset.
 */
export default async function ForgotPage({ params }: { params: Promise<{ locale: string }> }) {
    const { locale } = await params;
    redirect(`/${locale === 'en' ? 'en' : 'sv'}/login`);
}
