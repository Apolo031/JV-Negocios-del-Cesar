import { NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/apiAuth';

export const runtime = 'nodejs';

const MAX_BYTES = 8 * 1024 * 1024;
const MEDIOS_CONOCIDOS = ['Facebook', 'Instagram', 'TikTok', 'Google Ads', 'Volantes / impresos', 'Radio'];

/** Claude a veces envuelve el JSON en una fila de código aunque se le pida que no lo haga. */
function extractJson(text) {
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  return JSON.parse(match ? match[0] : cleaned);
}

const PROMPT = `Estos archivos son de una compra de publicidad de una joyería: puede venir la factura o cuenta de cobro (de la plataforma de anuncios, de un influencer, de un proveedor de eventos, etc.), el comprobante de un pago o transferencia (voucher/Nequi/Daviplata/consignación), o ambos juntos.

Es NORMAL que la factura/cuenta de cobro traiga una fecha distinta a la del comprobante de pago (el cobro se emite un día y se paga otro), y que el pago sea solo un ABONO (ej. 50% para iniciar la producción/el servicio) en vez del valor total de la factura — en ningún caso se trata de un error, simplemente extrae lo que corresponda:
- Si hay comprobante de pago, usa SU fecha para "fecha" (es cuándo realmente salió el dinero) y SU valor para "costo" (lo efectivamente pagado en esta transacción, aunque sea menor al total de la factura). Si solo hay factura/cuenta de cobro sin comprobante, usa la fecha y el valor total de esa factura.
- Si el valor pagado es menor al valor total de la factura/cuenta de cobro (un abono), dilo en la descripción (ej. "Abono 50% — ...").

Extrae los datos y responde EXCLUSIVAMENTE en formato JSON (sin texto adicional, sin fila de código) con esta estructura exacta:
{
  "fecha": fecha del pago (o de la factura si no hay comprobante de pago separado), en formato "YYYY-MM-DD", o null si no aparece,
  "medio": el tipo de canal o concepto de este gasto publicitario. Si es claramente una de estas plataformas, usa EXACTO ese nombre: ${JSON.stringify(MEDIOS_CONOCIDOS)}. Si no es ninguna de esas (ej. patrocinio de un evento, pago a un influencer o comunicador social, vallas, prensa escrita, activación en punto de venta, etc.), NO escribas "Otro" — en su lugar escribe un nombre corto y específico para ese tipo de gasto (2-4 palabras, con mayúscula inicial, SIN fechas, SIN montos, SIN nombres propios de personas), para que gastos futuros del mismo tipo se puedan agrupar bajo el mismo nombre. Ejemplos de ese caso: "Patrocinio de evento", "Influencer", "Vallas publicitarias", "Prensa escrita",
  "costo": número entero en pesos colombianos — lo efectivamente pagado en ESTA transacción según el comprobante de pago (o el total de la factura si no hay comprobante separado), sin puntos ni comas ni símbolo $, o null si no aparece,
  "descripcion": texto breve (ej. nombre de la campaña o concepto del pago), agregando "Abono" al inicio si el pago es parcial frente al total de la factura, o null si no hay nada claro,
  "confianza": "Alta", "Media" o "Baja" según qué tan seguro estás de los valores extraídos
}
No inventes datos que no aparezcan — usa null. Responde SIEMPRE con el JSON completo y bien cerrado, sin cortarlo.`;

export async function POST(request) {
  try {
    await requireAdmin(request);

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ error: 'Falta configurar ANTHROPIC_API_KEY en las variables de entorno del servidor.' }, { status: 500 });
    }

    const { urls } = await request.json();
    if (!Array.isArray(urls) || urls.length === 0) {
      return NextResponse.json({ error: 'Faltan las URLs de los archivos.' }, { status: 400 });
    }
    if (urls.length > 4) {
      return NextResponse.json({ error: 'Máximo 4 archivos a la vez.' }, { status: 400 });
    }

    const bloques = [];
    for (const url of urls) {
      // Solo se descargan archivos del propio Storage del proyecto — nunca una
      // URL arbitraria que mande el cliente (aunque esta ruta ya es solo-admin).
      let parsed;
      try { parsed = new URL(url); } catch { parsed = null; }
      if (!parsed || parsed.hostname !== 'firebasestorage.googleapis.com') {
        return NextResponse.json({ error: 'Una de las URLs de archivo no es válida.' }, { status: 400 });
      }

      // La descarga se hace desde el servidor (no desde el navegador) porque el
      // bucket de Storage no trae encabezados CORS para que el cliente la lea
      // directo con fetch().
      const archivoRes = await fetch(url);
      if (!archivoRes.ok) {
        return NextResponse.json({ error: 'No se pudo descargar uno de los archivos desde Storage.' }, { status: 502 });
      }
      const mimeType = archivoRes.headers.get('content-type') || 'application/octet-stream';
      const arrayBuffer = await archivoRes.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_BYTES) {
        return NextResponse.json({ error: 'Uno de los archivos pesa demasiado (máx. 8MB).' }, { status: 400 });
      }
      const fileBase64 = Buffer.from(arrayBuffer).toString('base64');

      const esPdf = mimeType === 'application/pdf';
      const esImagen = mimeType.startsWith('image/');
      if (!esPdf && !esImagen) {
        return NextResponse.json({ error: 'Solo se pueden extraer datos de archivos PDF o imagen.' }, { status: 400 });
      }
      bloques.push(esPdf
        ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: fileBase64 } }
        : { type: 'image', source: { type: 'base64', media_type: mimeType, data: fileBase64 } });
    }

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        max_tokens: 1024,
        messages: [{ role: 'user', content: [...bloques, { type: 'text', text: PROMPT }] }],
      }),
    });

    if (!anthropicRes.ok) {
      const errBody = await anthropicRes.text();
      return NextResponse.json({ error: `Error del servicio de extracción: ${errBody}` }, { status: 502 });
    }

    const data = await anthropicRes.json();
    const text = (data.content || []).map((b) => b.text || '').join('\n');

    let extraido;
    try {
      extraido = extractJson(text);
    } catch {
      return NextResponse.json({ error: 'La IA no devolvió un JSON válido: ' + text.slice(0, 300) }, { status: 502 });
    }

    return NextResponse.json({ extraido });
  } catch (err) {
    return NextResponse.json({ error: err.message || 'Error al extraer los datos de publicidad' }, { status: err.status || 500 });
  }
}
