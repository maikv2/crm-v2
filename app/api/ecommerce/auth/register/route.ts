import { NextResponse } from "next/server";
import { sendEmail } from "@/lib/send-email";
import {
  buildSignupEmail,
  createSignupCode,
  findSignupConflict,
  hasValidEcommerceApiKey,
  parseSignupData,
} from "@/lib/ecommerce-signup";

/**
 * Passo 1 do cadastro pelo site: valida os dados, confere se o CPF/CNPJ ou
 * e-mail ja tem conta e manda o codigo de confirmacao por e-mail. Nao grava
 * nada no banco ainda - o cliente so e criado no passo 2 (register/confirm).
 */
export async function POST(request: Request) {
  try {
    if (!hasValidEcommerceApiKey(request)) {
      return NextResponse.json({ error: "Acesso nao autorizado." }, { status: 401 });
    }

    const parsed = parseSignupData(await request.json().catch(() => null));
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const conflict = await findSignupConflict(parsed.data);
    if (conflict) {
      return NextResponse.json({ error: conflict }, { status: 409 });
    }

    const { code, token, expiresAt } = createSignupCode(parsed.data);
    const email = buildSignupEmail(parsed.data, code);

    try {
      await sendEmail({ to: parsed.data.email, ...email });
    } catch (error) {
      console.error("POST /api/ecommerce/auth/register - falha ao enviar o codigo:", error);
      return NextResponse.json(
        { error: "Não conseguimos enviar o código pro seu e-mail agora. Confira o e-mail digitado e tente de novo." },
        { status: 502 },
      );
    }

    return NextResponse.json({ ok: true, token, expiresAt, email: parsed.data.email });
  } catch (error) {
    console.error("POST /api/ecommerce/auth/register error:", error);
    return NextResponse.json({ error: "Não foi possível iniciar o cadastro." }, { status: 500 });
  }
}
