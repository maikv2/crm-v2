import crypto from "crypto";
import bcrypt from "bcryptjs";
import { ExhibitorStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { locateAddress } from "@/lib/geocoding";

/**
 * Cadastro de cliente feito pelo site (v2-storefront), com confirmacao de
 * e-mail por codigo de 6 digitos.
 *
 * Fluxo (sem tabela nova - nada e gravado antes do e-mail ser confirmado):
 *  1. POST /api/ecommerce/auth/register -> valida os dados, manda o codigo
 *     pro e-mail e devolve um token assinado (HMAC) com e-mail, documento e
 *     validade. O codigo so existe no e-mail.
 *  2. POST /api/ecommerce/auth/register/confirm -> mesmos dados + codigo +
 *     token. Se bater, cria o Client com acesso ao portal (mesmo usuario e
 *     senha que o site usa pra entrar via /api/ecommerce/auth/login).
 */

export const SIGNUP_CODE_TTL_MS = 15 * 60 * 1000;

export function hasValidEcommerceApiKey(request: Request) {
  const expectedKey = process.env.ECOMMERCE_API_KEY?.trim();
  if (!expectedKey) return false;
  const headerKey =
    request.headers.get("x-ecommerce-key") || request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
  return headerKey === expectedKey;
}

function onlyDigits(value: unknown) {
  return String(value ?? "").replace(/\D/g, "");
}

function text(value: unknown) {
  return String(value ?? "").trim().replace(/\s+/g, " ");
}

function isValidCpf(value: string) {
  const cpf = onlyDigits(value);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const digit = (base: string) => {
    const sum = base.split("").reduce((acc, d, i) => acc + Number(d) * (base.length + 1 - i), 0);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  const d1 = digit(cpf.slice(0, 9));
  const d2 = digit(cpf.slice(0, 9) + d1);
  return cpf.slice(9) === `${d1}${d2}`;
}

function isValidCnpj(value: string) {
  const cnpj = onlyDigits(value);
  if (cnpj.length !== 14 || /^(\d)\1{13}$/.test(cnpj)) return false;
  const digit = (base: string) => {
    const weights = base.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = base.split("").reduce((acc, d, i) => acc + Number(d) * weights[i], 0);
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const d1 = digit(cnpj.slice(0, 12));
  const d2 = digit(cnpj.slice(0, 12) + d1);
  return cnpj.slice(12) === `${d1}${d2}`;
}

export type SignupData = {
  personType: "PF" | "PJ";
  companyName: string;
  document: string;
  stateRegistration: string;
  stateRegistrationExempt: boolean;
  contactName: string;
  email: string;
  whatsapp: string;
  password: string;
  address: {
    cep: string;
    street: string;
    number: string;
    complement: string;
    neighborhood: string;
    city: string;
    state: string;
  };
};

/** Normaliza e valida o corpo enviado pelo site. */
export function parseSignupData(body: any): { ok: true; data: SignupData } | { ok: false; error: string } {
  const personType = body?.personType === "PF" ? "PF" : "PJ";
  const isPf = personType === "PF";
  const address = body?.address ?? {};
  const data: SignupData = {
    personType,
    companyName: text(body?.companyName),
    document: onlyDigits(body?.document),
    stateRegistration: text(body?.stateRegistration),
    stateRegistrationExempt: isPf ? true : Boolean(body?.stateRegistrationExempt),
    contactName: text(body?.contactName),
    email: text(body?.email).toLowerCase(),
    whatsapp: onlyDigits(body?.whatsapp),
    password: String(body?.password ?? ""),
    address: {
      cep: onlyDigits(address.cep),
      street: text(address.street),
      number: text(address.number),
      complement: text(address.complement),
      neighborhood: text(address.neighborhood ?? address.district),
      city: text(address.city),
      state: text(address.state).toUpperCase(),
    },
  };

  if (isPf ? !isValidCpf(data.document) : !isValidCnpj(data.document)) {
    return { ok: false, error: `${isPf ? "CPF" : "CNPJ"} inválido. Confira os números e tente novamente.` };
  }
  if (!data.companyName) {
    return { ok: false, error: isPf ? "Informe seu nome completo." : "Informe a razão social." };
  }
  if (isPf && data.companyName.split(" ").length < 2) {
    return { ok: false, error: "Informe o nome completo (nome e sobrenome)." };
  }
  if (!isPf && !data.contactName) {
    return { ok: false, error: "Informe o nome do contato." };
  }
  if (!isPf && !data.stateRegistrationExempt && !data.stateRegistration) {
    return { ok: false, error: "Informe a Inscrição Estadual ou marque como isento." };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(data.email)) {
    return { ok: false, error: "Informe um e-mail válido." };
  }
  if (data.whatsapp.length < 10) {
    return { ok: false, error: "Informe um WhatsApp válido com DDD." };
  }
  if (data.password.length < 6) {
    return { ok: false, error: "A senha precisa ter pelo menos 6 caracteres." };
  }
  const a = data.address;
  if (a.cep.length !== 8 || !a.street || !a.number || !a.neighborhood || !a.city || a.state.length !== 2) {
    return { ok: false, error: "Preencha o endereço completo (CEP, rua, número, bairro, cidade e UF)." };
  }
  return { ok: true, data };
}

/** Bloqueia CPF/CNPJ ou e-mail que ja tem cadastro no CRM. */
export async function findSignupConflict(data: SignupData): Promise<string | null> {
  const isPf = data.personType === "PF";
  const byDocument = await prisma.client.findFirst({
    where: isPf ? { cpf: data.document } : { cnpj: data.document },
    select: { id: true, portalEnabled: true, portalPasswordHash: true },
  });
  if (byDocument) {
    return byDocument.portalEnabled && byDocument.portalPasswordHash
      ? `Já existe uma conta com este ${isPf ? "CPF" : "CNPJ"}. Entre com sua senha ou use "Esqueci minha senha".`
      : `Este ${isPf ? "CPF" : "CNPJ"} já é cliente da V2. Fale com a gente pelo WhatsApp pra liberarmos seu acesso ao site.`;
  }

  const byEmail = await prisma.client.findFirst({
    where: {
      portalEnabled: true,
      OR: [
        { email: { equals: data.email, mode: "insensitive" } },
        { billingEmail: { equals: data.email, mode: "insensitive" } },
      ],
    },
    select: { id: true },
  });
  if (byEmail) {
    return 'Já existe uma conta com este e-mail. Entre com sua senha ou use "Esqueci minha senha".';
  }
  return null;
}

function getSecret() {
  return (
    process.env.ECOMMERCE_SIGNUP_SECRET ||
    process.env.PASSWORD_RESET_SECRET ||
    process.env.NEXTAUTH_SECRET ||
    process.env.JWT_SECRET ||
    process.env.ECOMMERCE_API_KEY ||
    ""
  ).trim();
}

function sign(email: string, document: string, code: string, expiresAt: number) {
  return crypto
    .createHmac("sha256", getSecret())
    .update(`ecommerce-signup|${email}|${document}|${code}|${expiresAt}`)
    .digest("base64url");
}

export function createSignupCode(data: SignupData) {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = Date.now() + SIGNUP_CODE_TTL_MS;
  return { code, expiresAt, token: `${expiresAt}.${sign(data.email, data.document, code, expiresAt)}` };
}

export function checkSignupCode(data: SignupData, code: unknown, token: unknown): string | null {
  const [rawExpires, signature] = String(token ?? "").split(".");
  const expiresAt = Number(rawExpires);
  const cleanCode = onlyDigits(code);
  if (!expiresAt || !signature || cleanCode.length !== 6) {
    return "Digite os 6 números do código enviado pro seu e-mail.";
  }
  if (Date.now() > expiresAt) {
    return 'Esse código expirou. Clique em "Reenviar código" pra receber um novo.';
  }
  const expected = Buffer.from(sign(data.email, data.document, cleanCode, expiresAt));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) {
    return "Código incorreto. Confira os 6 números enviados pro seu e-mail.";
  }
  return null;
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

export function buildSignupEmail(data: SignupData, code: string) {
  const firstName = (data.personType === "PF" ? data.companyName : data.contactName).split(" ")[0] || "";
  const greeting = firstName ? `Olá, ${escapeHtml(firstName)}!` : "Olá!";
  return {
    subject: `${code} é seu código de confirmação - V2 Distribuidora`,
    text: `${firstName ? `Olá, ${firstName}!` : "Olá!"}\n\nSeu código de confirmação do cadastro na loja V2 Distribuidora: ${code}\n\nO código vale por 15 minutos. Se você não pediu esse cadastro, ignore este e-mail.`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;max-width:480px;margin:0 auto;color:#111">
<h2 style="color:#0033ff;margin:0 0 12px">V2 Distribuidora</h2>
<p>${greeting}</p>
<p>Use o código abaixo pra confirmar seu e-mail e concluir o cadastro na loja V2:</p>
<p style="font-size:32px;font-weight:bold;letter-spacing:8px;background:#f1f4ff;padding:16px;text-align:center;border-radius:8px;margin:20px 0">${code}</p>
<p style="color:#555;font-size:13px">O código vale por 15 minutos. Se você não pediu esse cadastro, é só ignorar este e-mail.</p>
</div>`,
  };
}

async function generateNextClientCode() {
  const clientsWithCode = await prisma.client.findMany({ where: { code: { not: null } }, select: { code: true } });
  const numericCodes = clientsWithCode
    .map((client) => Number(String(client.code ?? "").replace(/\D/g, "")))
    .filter((value) => Number.isFinite(value) && value > 0);
  const next = numericCodes.length > 0 ? Math.max(...numericCodes) + 1 : 1;
  return String(next).padStart(4, "0");
}

async function tryLocate(data: SignupData) {
  try {
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000));
    const located = await Promise.race([
      locateAddress({
        street: data.address.street,
        number: data.address.number,
        district: data.address.neighborhood,
        city: data.address.city,
        state: data.address.state,
        cep: data.address.cep,
        country: "Brasil",
      }),
      timeout,
    ]);
    if (located && typeof located.latitude === "number" && typeof located.longitude === "number") {
      return { latitude: located.latitude, longitude: located.longitude, locationSource: located.source };
    }
  } catch (error) {
    console.warn("Cadastro pelo site: nao foi possivel localizar o endereco no mapa.", error);
  }
  return { latitude: null, longitude: null, locationSource: null };
}

/** Cria o cliente no CRM com acesso ao portal/site. */
export async function createClientFromSignup(data: SignupData) {
  const isPf = data.personType === "PF";
  const portalPasswordHash = await bcrypt.hash(data.password, 10);
  const location = await tryLocate(data);
  const createdAt = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  const notes = [
    `Cadastro feito pelo site v2distribuidora.com em ${createdAt} (e-mail confirmado por código).`,
    !isPf && data.contactName ? `Contato: ${data.contactName}` : null,
    "Região ainda não definida - atribuir a região do cliente.",
  ]
    .filter(Boolean)
    .join("\n");

  let code = await generateNextClientCode();
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const client = await prisma.client.create({
        data: {
          name: data.companyName,
          tradeName: data.companyName,
          legalName: isPf ? null : data.companyName,
          personType: isPf ? "FISICA" : "JURIDICA",
          cpf: isPf ? data.document : null,
          cnpj: isPf ? null : data.document,
          roleClient: true,
          email: data.email,
          billingEmail: data.email,
          whatsapp: data.whatsapp,
          stateRegistrationIndicator: isPf ? "NAO_CONTRIBUINTE" : data.stateRegistrationExempt ? "ISENTO" : "CONTRIBUINTE",
          stateRegistration: isPf || data.stateRegistrationExempt ? null : data.stateRegistration,
          country: "Brasil",
          cep: data.address.cep,
          street: data.address.street,
          number: data.address.number,
          complement: data.address.complement || null,
          district: data.address.neighborhood,
          city: data.address.city,
          state: data.address.state,
          notes,
          active: true,
          code,
          portalEnabled: true,
          portalPasswordHash,
          latitude: location.latitude,
          longitude: location.longitude,
          locationSource: location.locationSource,
          mapStatus: "CLIENT",
          needsReturn: false,
          otherContacts:
            !isPf && data.contactName
              ? { create: [{ person: data.contactName, email: data.email, mobile: data.whatsapp, role: "Contato (cadastro pelo site)" }] }
              : undefined,
        },
      });
      return client;
    } catch (error: any) {
      // Codigo repetido (dois cadastros ao mesmo tempo): tenta o proximo.
      if (error?.code === "P2002" && String(error?.meta?.target ?? "").includes("code")) {
        code = String(Number(code) + 1).padStart(4, "0");
        continue;
      }
      throw error;
    }
  }
  throw new Error("Nao foi possivel gerar um codigo unico para o cliente.");
}

/** Mesmo formato de cliente que /api/ecommerce/auth/login devolve pro site. */
export async function toEcommerceClient(client: Awaited<ReturnType<typeof createClientFromSignup>>) {
  const activeExhibitor = await prisma.exhibitor.findFirst({
    where: { clientId: client.id, status: ExhibitorStatus.ACTIVE },
    select: { id: true },
  });
  return {
    id: client.id,
    companyName: client.tradeName || client.legalName || client.name,
    legalName: client.legalName || client.name,
    code: client.code,
    cnpj: client.cnpj,
    cpf: client.cpf,
    email: client.email || client.billingEmail,
    whatsapp: client.whatsapp || client.phone,
    stateRegistration: client.stateRegistration,
    address: {
      cep: client.cep,
      street: client.street,
      number: client.number,
      complement: client.complement,
      district: client.district,
      city: client.city,
      state: client.state,
    },
    hasActiveDisplay: Boolean(activeExhibitor),
  };
}
