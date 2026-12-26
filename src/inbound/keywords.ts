// Code evidence in languages other than English. As in English, only phrases that name a sign-in code count:
// a bare "code" needs a possessive or a colon, and discount or postal codes are excluded.
const SPACE = String.raw`[ \t\r\n]{1,3}`;
const phrase = (words: string) => words.replaceAll(" ", SPACE);
// \b is ASCII only, so accented and Cyrillic words need their own boundaries.
const words = (alternatives: string[]) =>
  new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${alternatives.map(phrase).join("|")})(?![\p{L}\p{N}])`, "giu");

const NOT_A_SIGN_IN_CODE = String.raw`(?![\s-]{1,3}(?:promo|postal|cadeau|de (?:réduction|remise|descuento|desconto|cupom)|promocional|sconto|fiscale|postale|купона|скидки))`;

const PHRASES = words([
  // German
  "(?:bestätigungs|verifizierungs|verifikations|sicherheits|anmelde|einmal|zugangs|login)-?code",
  "einmalpasswort",
  "(?:ihr|dein) code",
  // French
  "code (?:de (?:vérification|confirmation|sécurité|connexion|validation)|d['’](?:accès|authentification)|à usage unique)",
  `(?:votre|ton) code${NOT_A_SIGN_IN_CODE}`,
  // Spanish and Portuguese
  "código (?:de (?:verificación|confirmación|seguridad|acceso|verificação|confirmação|segurança|acesso)|de un solo uso)",
  `(?:tu|su|seu|teu) código${NOT_A_SIGN_IN_CODE}`,
  // Italian
  "codice (?:di (?:verifica|conferma|sicurezza|accesso)|monouso)",
  `il (?:tuo|suo) codice${NOT_A_SIGN_IN_CODE}`,
  // Dutch
  "(?:verificatie|bevestigings|beveiligings|inlog)code",
  "(?:je|uw) code",
  // Turkish
  "(?:doğrulama|onay|güvenlik|giriş) kodu(?:nuz)?",
  // Russian
  "(?:проверочный|одноразовый) код",
  "код (?:подтверждения|проверки|безопасности|доступа|для (?:входа|подтверждения))",
  `ваш код${NOT_A_SIGN_IN_CODE}`,
]);

// "Código: 123456" on its own.
const BARE_AND_COLON = /(?<=(?:^|[\n.!?])[ \t\r]{0,3})(?:code|código|codice|kod|kodunuz|код)(?=[ \t]{0,3}:)/giu;

// Chinese and Japanese don't space their words, and Korean attaches particles: no boundaries.
const CJK =
  /認証コード|確認コード|検証コード|セキュリティコード|ログインコード|ワンタイム(?:パスワード|コード)|验证码|校验码|驗證碼|校驗碼|确认码|动态密码|인증[ \t]?(?:번호|코드)|확인[ \t]?코드|보안[ \t]?코드/g;

export const LOCAL_KEYWORDS = [PHRASES, BARE_AND_COLON, CJK];

// "123456 ist Ihr ...", "123456是您的...": the code first, then a keyword in the same sentence.
export const LOCAL_COPULA = /^[ \t]{0,3}(?:(?:ist|est|es|é|è|is(?=[ \t]{1,3}(?:je|uw)[ \t]))(?![\p{L}\p{N}])|是|为|為|—|–)/iu;

const FULL_WIDTH: Record<string, string> = { "：": ":", "。": "!", "！": "!", "？": "?" };

/** Full-width punctuation and digits as ASCII, one for one, so the rules for both are the same. */
export const narrow = (text: string) => text.replace(/[：。！？０-９]/g, (c) => FULL_WIDTH[c] ?? String.fromCharCode(c.charCodeAt(0) - 0xfee0));
