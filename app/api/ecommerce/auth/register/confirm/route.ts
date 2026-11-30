import { NextResponse } from "next/server";
import {
  checkSignupCode,
  createClientFromSignup,
  findSignupConflict,
  hasValidEcommerceApiKey,
  parseSignupData,
  toEcommerceClient,
} from "@/lib/ecommerce-signup";

/**
 * Passo 2 do cadastro pelo site: confere o codigo enviado por e-mail e cria o
 * cliente no CRM ja com acesso ao portal (usuario = e-mail/CPF/CNPJ/codigo,
 * senha = a que a pessoa escolheu no site). Devolve o cliente no mesmo
 * formato do /api/ecommerce/auth/login, pro site ja entrar logado.
 */
export async function POST(request: Request) {
  try {
    if (!hasValidEcommerceApiKey(request)) {
      return NextResponse.json({ error: "Acesso nao autorizado." }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const parsed = parseSignupData(body);
    if (!parsed.ok) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const codeError = checkSignupCode(parsed.data, body?.code, body?.token);
    if (codeError) {
      return NextResponse.json({ error: codeError }, { status: 400 });
    }

    const conflict = await findSignupConflict(parsed.data);
    if (conflict) {
      return NextResponse.json({ error: conflict }, { status: 409 });
    }

    const client = await createClientFromSignup(parsed.data);
    return NextResponse.json({ ok: true, client: await toEcommerceClient(client) }, { status: 201 });
  } catch (error: any) {
    console.error("POST /api/ecommerce/auth/register/confirm error:", error);
    if (error?.code === "P2002") {
      return NextResponse.json({ error: "Já existe um cadastro com esse CPF/CNPJ." }, { status: 409 });
    }
    return NextResponse.json({ error: "Não foi possível concluir o cadastro." }, { status: 500 });
  }
}
