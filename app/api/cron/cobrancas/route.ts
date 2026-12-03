import { processarLembretesCobranca } from "@/lib/cobranca";

// Lembrete diário das mensalidades (cron da Vercel, ver vercel.json): e-mail
// 3 dias antes, no dia e 3 dias depois do vencimento.
//
// A Vercel manda "Authorization: Bearer $CRON_SECRET". Sem o segredo
// configurado o endpoint fica fechado.

export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const segredo = process.env.CRON_SECRET;
  if (!segredo) return new Response("cron secret não configurado", { status: 503 });
  if (req.headers.get("authorization") !== `Bearer ${segredo}`) {
    return new Response("unauthorized", { status: 401 });
  }

  const r = await processarLembretesCobranca();
  return Response.json(r);
}
