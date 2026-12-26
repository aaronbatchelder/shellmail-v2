import { describe, expect, it } from "vitest";
import { extractCodes } from "../src/inbound/extract";
import { LOCAL_KEYWORDS } from "../src/inbound/keywords";

const SAME_LINE: [string, string][] = [
  ["German", "Ihr Bestätigungscode lautet: 638204"],
  ["German, hyphenated", "Dein Sicherheits-Code: 638204"],
  ["French", "Votre code de vérification est 638204"],
  ["French, spaced colon", "Code à usage unique\u00a0: 638204"],
  ["Spanish", "Tu código de verificación es 638204"],
  ["Portuguese", "Seu código de verificação: 638204"],
  ["Italian", "Il tuo codice di verifica è 638204"],
  ["Dutch", "Je verificatiecode is 638204"],
  ["Turkish", "Doğrulama kodunuz: 638204"],
  ["Russian", "Ваш код подтверждения: 638204"],
  ["Japanese", "認証コード：638204"],
  ["Japanese, full-width digits", "確認コードは６３８２０４です。"],
  ["Chinese", "您的验证码是638204，5分钟内有效。"],
  ["Chinese, traditional", "您的驗證碼：638204"],
  ["Korean", "인증번호 [638204]를 입력해 주세요."],
  ["upper case", "BESTÄTIGUNGSCODE: 638204"],
  ["decomposed accents", "Tu co\u0301digo de verificacio\u0301n es 638204"],
  ["bare word and colon", "Código: 638204"],
  ["code first, German", "638204 ist Ihr Verifizierungscode."],
  ["code first, Chinese", "638204是您的验证码"],
];

const NEXT_LINE = [
  "Gib diesen Bestätigungscode ein:", "Saisissez votre code de vérification :", "Introduce este código de verificación:",
  "Use o código de verificação abaixo:", "Inserisci il codice di verifica:", "Voer deze verificatiecode in:",
  "Aşağıdaki doğrulama kodu ile devam edin:", "Введите код подтверждения:", "以下のワンタイムパスワードを入力してください。",
  "请输入以下校验码：", "아래 인증 코드를 입력하세요.",
];

describe("non-English verification mail", () => {
  it.each(SAME_LINE)("%s", (_name, body) => {
    expect(extractCodes("", body)).toEqual(["638204"]);
  });

  it.each(NEXT_LINE)("finds the code on the line after %j", (intro) => {
    expect(extractCodes("", `${intro}\n\n638204\n\nAcme`)).toEqual(["638204"]);
  });

  it.each([
    "Votre code promo : 638204", "Tu código postal: 28013", "Ihr Rabattcode: 638204", "Il tuo codice fiscale: 638204",
    "Ваш код купона: 638204", "Uw klantnummer: 638204", "Bestellnummer 638204", "订单号：638204", "주문번호 638204",
  ])("takes nothing from %j", (body) => {
    expect(extractCodes("", body)).toEqual([]);
  });

  it.each([
    ["spaces after a phrase", `code de${" ".repeat(2_097_152)}x`],
    ["repeated starts", "código de ".repeat(209_715)],
    ["CJK", "验证".repeat(1_048_576)],
    ["colons", `${" ".repeat(2_097_152)}code`],
  ])("matches 2 MB quickly: %s", (_name, text) => {
    const start = Date.now();
    for (const re of LOCAL_KEYWORDS) [...text.matchAll(re)];
    extractCodes(text, text);
    expect(Date.now() - start).toBeLessThan(3000);
  });
});
