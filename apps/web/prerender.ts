import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { createServer, type Plugin } from "vite";

/**
 * Puts the first screen a new visitor sees into index.html at build time, so
 * the page has its heading and text before (or without) JavaScript. React
 * draws over it once the app starts.
 */
export function prerenderFirstScreen(): Plugin {
  return {
    name: "prerender-first-screen",
    apply: "build",
    async transformIndexHtml(html) {
      const server = await createServer({
        configFile: false,
        logLevel: "error",
        appType: "custom",
        server: { middlewareMode: true, hmr: false, ws: false },
        optimizeDeps: { noDiscovery: true },
      });
      try {
        const { SetupView } = (await server.ssrLoadModule(
          "/src/components/Setup.tsx",
        )) as typeof import("./src/components/Setup.js");
        const markup = renderToString(createElement(SetupView, { joining: false, onDone: () => {} }));
        return html.replace('<div id="root"></div>', () => `<div id="root">${markup}</div>`);
      } finally {
        await server.close();
      }
    },
  };
}
