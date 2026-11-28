import CommerceSettings from '@/components/admin/CommerceSettings';
import { PageHeader } from '@/components/admin/ui';
import { accentFor } from '../nav';
import { listDiscountCodes, listShippingRules } from '@/lib/commerceOperations';

export const dynamic = 'force-dynamic';
export default async function CommercePage() {
  const [discounts, shippingRules] = await Promise.all([listDiscountCodes(), listShippingRules()]);
  return (
    <>
      <PageHeader
        kicker={`${discounts.length} rabattkoder · ${shippingRules.length} fraktregler`}
        title="Rabattkoder och frakt"
        accent={accentFor('/admin/commerce')}
        description="Rabattkoder och fraktregler gäller i kassan, med kort och med faktura. Beloppet
          fryses på ordern när kassan öppnas. Manuella fakturor använder inte rabattkoder."
      />
      <CommerceSettings discounts={discounts} shippingRules={shippingRules} />
    </>
  );
}
