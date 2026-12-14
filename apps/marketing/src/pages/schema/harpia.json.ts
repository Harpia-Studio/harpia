import type { APIRoute } from "astro";

import { buildHarpiaProjectFileJsonSchema } from "@harpia/shared/harpiaProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildHarpiaProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
