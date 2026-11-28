import { NextResponse } from 'next/server';
import { readFile } from 'fs/promises';
import path from 'path';

export async function GET() {
    try {
        const filePath = path.join(process.cwd(), 'public', 'Econa_kraftledning.pdf');
        const fileBuffer = await readFile(filePath);

        return new NextResponse(fileBuffer, {
            status: 200,
            headers: {
                'Content-Type': 'application/pdf',
                'Content-Disposition': 'inline',
                'Cache-Control': 'no-store, no-cache, must-revalidate',
                'X-Content-Type-Options': 'nosniff',
                // Får ramas in av vår egen Econa-sida och ingen annan.
                'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'",
            },
        });
    } catch {
        return NextResponse.json({ error: 'PDF not found' }, { status: 404 });
    }
}
