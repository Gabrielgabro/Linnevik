import { NextRequest, NextResponse } from 'next/server';
import { readJson, requireAdmin, routeId } from '@/lib/adminRoute';
import { OrderReturnError, returnOrderItems } from '@/lib/ordersDb';

type Params = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Params) {
  const auth = await requireAdmin(request);
  if ('response' in auth) return auth.response;
  const orderId = routeId((await params).id);
  if (orderId === null) return NextResponse.json({ error: 'Ogiltigt id.' }, { status: 400 });
  const parsed = await readJson(request);
  if ('response' in parsed) return parsed.response;
  const body = parsed.body;
  if (!Array.isArray(body.items)) {
    return NextResponse.json({ error: 'Välj minst en rad att returnera.' }, { status: 400 });
  }
  try {
    await returnOrderItems({
      orderId,
      items: body.items.map(item => ({
        orderItemId: Number((item as Record<string, unknown>).orderItemId),
        quantity: Number((item as Record<string, unknown>).quantity),
      })),
      restock: body.restock !== false,
      actor: auth.user,
      note: body.note ? String(body.note).trim().slice(0, 2_000) : null,
    });
    return NextResponse.json({ ok: true }, { status: 201 });
  } catch (error) {
    if (error instanceof OrderReturnError) return NextResponse.json({ error: error.message }, { status: 400 });
    // Allt annat är vårt fel, inte admins. Felet från databasen bär hela
    // frågan och hör hemma i loggen, inte på skärmen.
    console.error('[admin] returnOrderItems failed:', error);
    return NextResponse.json({ error: 'Returen kunde inte registreras. Försök igen, och se loggen om det upprepas.' }, { status: 500 });
  }
}
