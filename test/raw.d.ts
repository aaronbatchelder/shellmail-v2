// test/raw.d.ts
// Vite's ?raw imports (test/deploy-config.test.ts reads wrangler.jsonc this way).
declare module "*?raw" {
  const content: string;
  export default content;
}
