import "server-only";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { enviarEmail, htmlCobranca } from "@/lib/email";
import { baseUrlServidor } from "@/lib/base-url";
import { logoBase64, LOGO_CID } from "@/lib/logo-email";

type Resultado = { ok: true; id?: string } | { ok: false; erro: string };

// Hoje no fuso de Brasília ("2026-12-03"). O servidor roda em UTC.
const hojeBrasilia = () => new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(new Date());

// O vencimento é gravado como data (00:00 UTC); a parte de data UTC é o dia certo.
const diaVencimento = (d: Date) => d.toISOString().slice(0, 10);

// Dias até o vencimento: 0 = vence hoje, negativo = em atraso.
function diasParaVencer(vencimento: Date): number {
  const hoje = Date.parse(`${hojeBrasilia()}T00:00:00Z`);
  const venc = Date.parse(`${diaVencimento(vencimento)}T00:00:00Z`);
  return Math.round((venc - hoje) / 86_400_000);
}

// Envia o e-mail de cobrança de uma fatura ao assinante e GRAVA o status do envio
// na própria fatura (emailStatus/emailEm/emailErro) p/ o badge no admin. Garante um
// tokenPublico p/ o link de pagamento (/pagar/[token]). `reenvio` diferencia o rótulo
// ENVIADO (1º envio, ao gerar) de REENVIADO (botão reenviar). Não lança: registra a
// falha na fatura e devolve o erro. Usado pelo admin e pelo lembrete diário.
export async function enviarCobrancaFatura(faturaId: string, reenvio: boolean): Promise<Resultado> {
  const fatura = await prisma.fatura.findUnique({
    where: { id: faturaId },
    include: { user: { select: { nome: true, email: true } } },
  });
  if (!fatura) return { ok: false, erro: "Fatura não encontrada." };
  if (fatura.status === "PAGA" || fatura.status === "CANCELADA") {
    return { ok: false, erro: "Fatura já paga/cancelada — não há cobrança a enviar." };
  }
  const para = fatura.user.email?.trim();
  if (!para) return { ok: false, erro: "O assinante não tem e-mail cadastrado." };

  try {
    // Garante token público p/ o link de pagamento.
    let token = fatura.tokenPublico;
    if (!token) {
      token = randomUUID().replace(/-/g, "");
      await prisma.fatura.update({ where: { id: fatura.id }, data: { tokenPublico: token } });
    }

    const pagarUrl = `${await baseUrlServidor()}/pagar/${token}`;
    const logo = await logoBase64().catch(() => null);

    // Quando a fatura já tem boleto no Asaas, o PDF vai anexado — o assinante
    // recebe o boleto pronto, sem depender de abrir o link.
    let boleto: { filename: string; content: string } | null = null;
    if (fatura.bankSlipUrl) {
      const { baixarBoletoPdf } = await import("@/lib/asaas");
      boleto = await baixarBoletoPdf(fatura.bankSlipUrl)
        .then((pdf) => ({ filename: `boleto-${fatura.competencia}.pdf`, content: pdf.toString("base64") }))
        .catch(() => null); // sem o PDF a cobrança segue com o link de pagamento
    }

    // Atraso é pela data, não pelo status: a fatura pode estar marcada como
    // ATRASADA no próprio dia do vencimento (gravada à meia-noite UTC).
    const dias = diasParaVencer(fatura.vencimento);
    const atrasada = dias < 0;

    const html = htmlCobranca({
      nome: fatura.user.nome ?? para,
      plano: fatura.planoNome,
      valor: Number(fatura.valor),
      vencimento: fatura.vencimento,
      pagarUrl,
      atrasada,
      venceHoje: dias === 0,
      logoCid: logo ? LOGO_CID : undefined,
      comBoletoAnexo: !!boleto,
    });
    const anexos = [
      ...(logo ? [{ filename: "easy-nfe.png", content: logo, contentId: LOGO_CID }] : []),
      ...(boleto ? [boleto] : []),
    ];
    await enviarEmail({
      para,
      assunto: atrasada
        ? "Sua mensalidade Easy-NFe está em atraso"
        : dias === 0
          ? "Sua mensalidade Easy-NFe vence hoje"
          : "Sua mensalidade Easy-NFe está a vencer",
      html,
      anexos: anexos.length ? anexos : undefined,
    });
    await prisma.fatura.update({
      where: { id: fatura.id },
      data: { emailStatus: reenvio ? "REENVIADO" : "ENVIADO", emailEm: new Date(), emailErro: null },
    });
    return { ok: true, id: para };
  } catch (e) {
    let msg = e instanceof Error ? e.message : String(e);
    if (/RESEND_API_KEY/.test(msg)) msg = "Envio de e-mail não configurado no servidor.";
    await prisma.fatura.update({
      where: { id: fatura.id },
      data: { emailStatus: "FALHA", emailEm: new Date(), emailErro: msg.slice(0, 300) },
    }).catch(() => {});
    return { ok: false, erro: msg };
  }
}

// Dias (em relação ao vencimento) em que o lembrete sai: 3 dias antes, no dia
// e 3 dias depois.
const DIAS_LEMBRETE = new Set([3, 0, -3]);

// Lembrete diário de cobrança (cron). Pega as faturas em aberto que caem num
// dos dias acima e ainda não receberam e-mail hoje.
export async function processarLembretesCobranca(): Promise<{ enviados: number; falhas: number }> {
  const hoje = hojeBrasilia();
  const base = Date.parse(`${hoje}T00:00:00Z`);
  const abertas = await prisma.fatura.findMany({
    where: {
      status: { in: ["PENDENTE", "ATRASADA"] },
      vencimento: { gte: new Date(base - 4 * 86_400_000), lt: new Date(base + 4 * 86_400_000) },
    },
    select: { id: true, vencimento: true, emailEm: true },
  });

  let enviados = 0;
  let falhas = 0;
  for (const f of abertas) {
    if (!DIAS_LEMBRETE.has(diasParaVencer(f.vencimento))) continue;
    const enviadoHoje =
      f.emailEm && new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(f.emailEm) === hoje;
    if (enviadoHoje) continue;
    const r = await enviarCobrancaFatura(f.id, false);
    if (r.ok) enviados++;
    else falhas++;
  }
  return { enviados, falhas };
}
