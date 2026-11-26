import type { Config } from "@react-router/dev/config";
import { vercelPreset } from "@vercel/react-router/vite";

// The Vercel preset is only applied on Vercel builds (VERCEL=1), so local
// `npm run dev` / `shopify app dev` keeps working exactly as before.
export default {
  ssr: true,
  presets: process.env.VERCEL ? [vercelPreset()] : [],
} satisfies Config;
