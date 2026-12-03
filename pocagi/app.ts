import { serve } from "bun";
import { join } from "path";

const server = serve({
  port: 80,
  async fetch(req) {
    const url = new URL(req.url);
    const host = req.headers.get("host") || "";

    console.log(`[${new Date().toISOString()}] Incoming request: ${host} ${url.pathname}`);

    if (host.includes("pocagi.com")) {
      const publicPath = "/home/ubuntu/egui_demo/web_demo";
      let path = url.pathname;
      if (path === "/") path = "/index.html";
      
      const file = Bun.file(join(publicPath, path));
      if (await file.exists()) {
        const response = new Response(file);
        
        // Cache busting and security headers
        response.headers.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
        response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
        response.headers.set("Cross-Origin-Embedder-Policy", "require-corp");
        
        if (path.endsWith(".wasm")) {
          response.headers.set("Content-Type", "application/wasm");
        } else if (path.endsWith(".js")) {
          response.headers.set("Content-Type", "application/javascript");
        }
        
        return response;
      }
      
      const index = Bun.file(join(publicPath, "index.html"));
      if (await index.exists()) {
        const response = new Response(index);
        response.headers.set("Cache-Control", "no-store");
        response.headers.set("Cross-Origin-Opener-Policy", "same-origin");
        response.headers.set("Cross-Origin-Embedder-Policy", "require-corp");
        return response;
      }

      return new Response("POCAGI App Not Found", { status: 404 });
    }

    if (host.includes("bhole.dev")) {
      return new Response("bhole.dev", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("madedesi")) {
      return new Response("madedesi.com", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("vipashaverma.com")) {
      return new Response("vipashaverma.com", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("nyaypalika.com")) {
      return new Response("nyaypalika.com", { headers: { "Content-Type": "text/html" } });
    } else if (host.includes("mynyay.com")) {
      return new Response("mynyay.com", { headers: { "Content-Type": "text/html" } });
    }

    return new Response("Oracle Mumbai Server Active", { headers: { "Content-Type": "text/html" } });
  },
});

console.log(`🚀 Bun server running at http://localhost:${server.port}`);
