// Realistic emails from review probes. A wrong code is worse than no code, so each expects an exact answer.
import { describe, expect, it } from "vitest";
import { extractCodes, extractLinks } from "../src/inbound/extract";

const EMAILS: [string, string, string, string | null][] = [
  ["github", "[GitHub] Please verify your device", "Hey octocat!\n\nA sign in attempt requires further verification because we did not recognize your device. To complete the sign in, enter the verification code on the unrecognized device.\n\nDevice: Chrome on macOS\nVerification code: 482913\n\nIf you did not attempt to sign in to your account, your password may be compromised. Visit https://github.com/settings/security to create a new, strong password for your GitHub account.\n\nThanks,\nThe GitHub Team\nGitHub, Inc. ・88 Colin P Kelly Jr Street ・San Francisco, CA 94107", "482913"],
  ["github-launch", "[GitHub] Your GitHub launch code", "Here's your GitHub launch code, @octocat!\n\nContinue signing up for GitHub by entering the code below:\n\n31415926\n\nOpen GitHub\n\nNot able to enter the code? Paste the following link into your browser:\nhttps://github.com/account_verifications/confirm/abc\n\nGitHub, Inc. ・88 Colin P Kelly Jr Street ・San Francisco, CA 94107", "31415926"],
  ["google-G", "G-482913 is your Google verification code", "Google\n\nG-482913 is your Google verification code.\n\nDon't share this code with anyone.", "482913"],
  ["google-email", "Your Google verification code", "Google Verify your email\n\nGoogle received a request to use you@example.com as a recovery email for Google Account a@gmail.com.\n\nUse this code to finish setting up this recovery email:\n\n482913\n\nThis code will expire in 24 hours.\n\nYou received this email to let you know about important changes to your Google Account and services.\n© 2026 Google LLC, 1600 Amphitheatre Parkway, Mountain View, CA 94043, USA", "482913"],
  ["microsoft", "Microsoft account security code", "Microsoft account\nSecurity code\n\nPlease use the following security code for the Microsoft account ab*****@example.com.\n\nSecurity code: 4829\n\nIf you don't recognize the Microsoft account ab*****@example.com, you can click here to remove your email address from that account.\n\nThanks,\nThe Microsoft account team", "4829"],
  ["microsoft-7", "Your single-use code", "Hi ab*****@example.com,\n\nWe received your request for a single-use code to use with your Microsoft account.\n\nYour single-use code is: 4829137\n\nIf you didn't request a code, you can safely ignore this email.\n\nThanks,\nThe Microsoft account team", "4829137"],
  ["apple", "Verify your Apple Account email address", "Verify your Apple Account.\n\nDear Jane,\n\nYou have selected this email address as your new Apple Account. To verify this email address belongs to you, enter the code below on the email verification page:\n\n482913\n\nThis code will expire three hours after this email was sent.\n\nWhy you received this email.\nApple requires verification whenever an email address is selected as an Apple Account.\n\nApple Support\n\nApple Account | Support | Privacy Policy\nCopyright © 2026 Apple Inc. One Apple Park Way, Cupertino, CA 95014, United States.", "482913"],
  ["slack", "Slack confirmation code: KXQ-7R2", "Confirm your email address\n\nYour confirmation code is below — enter it in your open browser window and we'll help you get signed in.\n\nKXQ-7R2\n\nIf you didn't request this email, there's nothing to worry about — you can safely ignore it.\n\nSlack Technologies, LLC · 500 Howard Street · San Francisco, CA 94105", "KXQ-7R2"],
  ["slack-digits", "Slack confirmation code: 482-913", "Confirm your email address\n\nYour confirmation code is below — enter it in your open browser window and we'll help you get signed in.\n\n482-913\n\nSlack Technologies, LLC · 500 Howard Street · San Francisco, CA 94105", "482913"],
  ["stripe", "Your Stripe verification code", "Stripe\n\nYour verification code is: 482913\n\nThis code will expire in 10 minutes. If you did not request this code, please ignore this email or contact support.\n\nStripe, 354 Oyster Point Blvd, South San Francisco, CA 94080", "482913"],
  ["amazon", "amazon.com: Sign-in attempt", "Amazon\n\nSomeone is attempting to sign in to your account.\n\nIf this was you, your verification code is:\n\n482913\n\nDon't share it with others.\n\nIf you did not attempt to sign in, please change your password.\n\n© 2026 Amazon.com, Inc. or its affiliates. All rights reserved. Amazon and all related marks are trademarks of Amazon.com, Inc. or its affiliates. Amazon.com, Inc., 410 Terry Avenue N., Seattle, WA 98109.", "482913"],
  ["amazon-otp-order", "Your Amazon order #112-4829137-5512331", "Hello Jane,\n\nThanks for your order. Your order #112-4829137-5512331 will arrive Dec 28.\n\nTo confirm delivery, share this one-time password with the driver: 482913\n\nOrder total: $49.99", "482913"],
  ["bank-sms", "", "Chase: Your one-time code is 48291337. Don't share it. Chase will NEVER call you for this code. Reply STOP to opt out.", "48291337"],
  ["bank-sms2", "", "BofA: DO NOT share this Sign-In code. We will NEVER call you or text you for it. Code 482913. Reply HELP if you didn't request it.", "482913"],
  ["bank-sms3", "", "482913 is your Wells Fargo verification code. Valid for 10 min. Ref 7712. Msg&data rates may apply.", "482913"],
  ["okta", "One-time verification code", "Okta\n\nHi Jane,\n\nYou have requested an email verification code to sign in to acme-corp.okta.com.\n\nYour verification code is\n\n482913\n\nThis code expires in 5 minutes.\n\nIf you didn't request this, contact your administrator.\n\nThis is an automatically generated message from Okta. Replies are not monitored or answered.", "482913"],
  ["auth0", "Verification Code", "Welcome to Acme\n\nYour verification code is: 482913\n\nIt will expire in 5 minutes.\n\nIf you did not make this request, you can safely ignore this email.\n\nPowered by Auth0", "482913"],
  ["auth0-pwless", "Welcome to Acme", "Welcome to Acme\n\nYour code is 482913\n\nAlternatively, you can click this link to log in: https://acme.auth0.com/passwordless/verify_redirect?scope=openid&verification_code=482913", "482913"],
  ["discord", "Verify Email Address for Discord", "Hey Jane,\n\nThanks for registering for an account on Discord! Before we get started, we just need to confirm that this is you. Click below to verify your email address:\n\nVerify Email\n\nNeed help? Contact our support team.\n\nSent by Discord • check our blog • @discord\n444 De Haro Street, Suite 200, San Francisco, CA 94107", null],
  ["discord-code", "Your Discord login verification code", "Hey Jane,\n\nYour Discord verification code is: 482913\n\nIf you didn't request this, change your password.\n\n444 De Haro Street, Suite 200, San Francisco, CA 94107", "482913"],
  ["magic-notion", "Your Notion login link", "Click the link below to log in to Notion.\n\nhttps://www.notion.so/loginwithemail?state=abc&token=xyz\n\nOr copy and paste this temporary login code:\n\nkiwi-fresh-river-cloud\n\nIf you didn't try to login, you can safely ignore this email.", null],
  ["magic-only", "Sign in to Linear", "Hi,\n\nClick the button below to sign in to Linear. This link will expire in 15 minutes and can only be used once.\n\nSign in to Linear\n\nIf the button doesn't work, copy and paste this URL: https://linear.app/auth/email?token=a8f9\n\nLinear Orbit, Inc. 2261 Market Street #4855, San Francisco, CA 94114", null],
  ["magic-slack", "Slack sign-in link", "Here's your magic link\n\nClick the button below to sign in to Acme on Slack. This link expires in 24 hours.\n\nSign in to Slack\n\nTeam: acme-2026.slack.com\n\nSlack Technologies, LLC · 500 Howard Street · San Francisco, CA 94105", null],
  ["reset-pw", "Reset your password", "Hi Jane,\n\nWe received a request to reset the password for your account (ID 48291337).\n\nClick the link below to choose a new password:\nhttps://acme.com/reset?token=abc\n\nThis link expires in 60 minutes. If you didn't request a password reset, ignore this email.\n\nAcme Inc., 100 Main St, Springfield, IL 62701", null],
  ["reset-pw-code", "Password reset code", "Use the code 482913 to reset your password. Your account ID is 99881234.", "482913"],
  ["order-and-code", "Confirm your purchase", "Order 1029384 placed on Dec 24.\n\nTo confirm this purchase, enter code 482913 in the app.\n\nNeed help? Call 1-800-555-0199.", "482913"],
  ["order-first", "Your order and verification", "Thanks! Your order number is 556677.\n\nVerify your email with this code: 482913", "482913"],
  ["order-bare", "Verify your email", "Your order 556677 has shipped. Track: 1Z999AA10123456784.\n\nYour verification code:\n482913", "482913"],
  ["subject-only", "482913 is your Acme sign-in code", "Hi,\n\nUse the code in the subject to sign in.\n\nAcme Inc, 100 Main St, Springfield IL 62701", "482913"],
  ["subject-only2", "Your Acme code: 482913", "This message was sent to you by Acme.", "482913"],
  ["subject-only-alnum", "Your code: K7XQ92", "", "K7XQ92"],
  ["lowercase", "Your verification code", "Your verification code is k7xq92", "k7xq92"],
  ["lowercase-subj", "Your code: k7xq92", "", "k7xq92"],
  ["dash-482-913", "Your code", "Enter 482-913 to continue", "482913"],
  ["G-only body", "Google", "G-482913 is your Google verification code.", "482913"],
  ["tiktok", "482913 is your verification code", "Verification code\n\nTo verify your account, enter this code in TikTok:\n\n482913\n\nVerification codes expire after 48 hours.\n\nIf you didn't request this code, you can ignore this message.", "482913"],
  ["x-twitter", "Your X confirmation code is p8w3kx2q", "Confirm your email address\n\nThere's one quick step you need to complete before creating your X account. Let's make sure this is the right email address for you — please confirm this is the right address to use for your new account.\n\nPlease enter this verification code to get started on X:\n\np8w3kx2q\n\nVerification codes expire after two hours.", "p8w3kx2q"],
  ["meta", "Your Facebook code", "FB-48291 is your Facebook confirmation code", "48291"],
  ["code-with-time", "Your code", "Your code is 482913. It was requested at 10:45 from IP 203.0.113.7 in San Francisco.", "482913"],
  ["code-number-near-keyword", "Your sign in", "Sign in attempt from device 7712 (iPhone). Your code is 482913.", "482913"],
  ["two-step-ref", "Security alert", "Security alert for account 48291337. Your 2FA code is 902114.", "902114"],
  ["unlabelled-near", "Your code", "Your verification request 556677 was received. Code: 482913", "482913"],
  ["shopify", "Your Shopify login code", "Log in to your store\n\nEnter this code to log in: 482913\n\nShopify Inc., 151 O'Connor Street, Ground floor, Ottawa, ON K2P 2L8, Canada", "482913"],
  ["uk-addr", "Your login code", "Your login code is 4829.\n\nAcme Ltd, 1 High St, London SW1A 1AA", "4829"],
  ["no-code-receipt", "Your receipt from Acme #2041-7782", "Receipt #2041-7782\nAmount paid $20.00\nDate paid December 24, 2026\nPayment method Visa - 4242\n\nQuestions? Visit https://acme.com/support\n\nConfirm your billing details in the dashboard.", null],
  ["no-code-security", "Security alert", "A new sign-in to your account from Chrome on Windows.\n\nIf this was you, you don't need to do anything. Device ID 7741823.", null],
  ["no-code-welcome", "Welcome to Acme", "Thanks for signing up! Confirm your email to get started. Your account number is 4829137. Plan: Pro 2026.", null],
  ["card-last4", "Confirm your payment", "Confirm the payment of 49.99 on card ending 4242.", null],
];

const MORE: [string, string, string | null][] = [
  ["Booking confirmed", "Booking confirmation ABC123 for your flight on Dec 28.", null],
  ["Security alert", "New sign-in from San Francisco 94107, United States.", null],
  ["Security alert", "We noticed a login from Chrome 120 on macOS 14. Error 4031.", null],
  ["Acme receipt 556677 - confirm your email", "Your code is 482913", "482913"],
  ["Your Acme code", "Use promo code SAVE2026 at checkout.", null],
  ["Sign in to Acme", "To sign in, follow steps 1 2 3 4 in the app.", null],
  ["Verify your account", "Hi, verify your account by clicking the link. Account: 48291337", null],
  ["Welcome", "Your login ID is 77120. Your temporary code is 482913.", "482913"],
  ["Your verification code", "Your verification code is 482913. Didn't request it? Contact support, ticket 9981 or visit acme.com/help/4831.", "482913"],
  ["Confirm your email", "Confirm your email: https://acme.com/c?token=abc\n\nAcme, 1455 Market St, San Francisco 94103", null],
  ["Login code", "Here's your login code\n\n4 8 2 9 1 3\n\n", "482913"],
  ["Verify", "Verification code:\n\n4\u00a08\u00a02\u00a09\u00a01\u00a03", "482913"],
  ["Your code", "Your code is 48 29 13", "482913"],
  ["Your one-time code", "Your one-time code is 4829 1337", "48291337"],
  ["Your code", "Your code is: 482913 (expires 10:45)", "482913"],
];

describe("realistic emails", () => {
  it.each(EMAILS)("%s", (_name, subject, body, expected) => {
    expect(extractCodes(subject, body)[0] ?? null).toBe(expected);
  });

  it.each(MORE)("%s / %s", (subject, body, expected) => {
    expect(extractCodes(subject, body)[0] ?? null).toBe(expected);
  });
});

describe("hostile URLs", () => {
  const urls = [
    "https://xn--acm-8ma.com/verify", "https://acmé.com/verify", "https://аcme.com/verify",
    "https://acme.com@evil.io/verify", "https://acme.com.evil.io/verify", "https://evil.io/#acme.com",
    "https://evil.io\\acme.com/verify", "https://acme.com\\@evil.io/x", "https:\\\\evil.io\\acme.com",
    "https://evil.io\\.acme.com/", "https://ac\tme.com/verify", "https://evil\n.io/verify", "https://evil.i\no/x",
    "http://acme.com%2F@evil.io", "http://acme.com%40evil.io/", "https://evil.io%2F.acme.com/", "https://evil.io%2eacme.com/",
    "https://evil.io/.acme.com", "https://evil.io?.acme.com", "https://evil.io;.acme.com/",
    "https://acme.com./verify", "https://ACME.COM/verify", "https:/evil.io/acme.com", "https:evil.io",
    "//evil.io/acme.com", "https://evil.io:443@acme.com/", "https://acme.com:443@evil.io/", "https://acme.com#@evil.io/",
    "https://acme.com?@evil.io/", "https://evil.io%00.acme.com/", "https://evil。io/verify", "https://evil.io\u3002acme.com/",
    "https://acme.com\uff0eevil.io/", "https://evil.io\uff0facme.com/", "https://evil.io\u2044acme.com/", "https://evil.io\u2215.acme.com/",
    "https://acme.com/redirect?to=https://evil.io", "  https://evil.io/acme.com", "https://acme.com\u200b.evil.io/",
    "https://evil.io\u00ad.acme.com/", "https://[::ffff:7f00:1]/", "https://2130706433/", "https://0177.0.0.1/",
    "https://acme.com\u0000.evil.io", "https://acme.com&@evil.io", "https://x.acme.com:80/", "http://acme.com:443/verify",
  ];

  it.each(urls)("never keeps a foreign or malformed host: %j", (url) => {
    for (const { url: kept, host } of extractLinks([url], "", "acme.com").kept) {
      expect(host).toMatch(/^([a-z0-9-]+\.)*acme\.com$/);
      expect(new URL(kept).hostname.replace(/\.$/, "")).toBe(host);
    }
  });

  it.each(["https://evil.io;.acme.com/", "https://a_b!.acme.com/", "https://$.acme.com/"])("rejects the malformed host in %s", (url) => {
    const r = extractLinks([url], "", "acme.com");
    expect(r.kept).toEqual([]);
    expect(r.ignored.map((l) => l.reason)).toEqual(["invalid_host"]);
  });
});
