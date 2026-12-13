import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

// Dev proxy: /api → FastAPI su 8001, così il frontend usa lo stesso dominio.
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    // PWA: manifest, Service Worker e cache offline del catalogo pubblico.
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.ico", "apple-touch-icon.png"],
      manifest: {
        name: "BonusRadar",
        short_name: "BonusRadar",
        description: "Trova i bonus pubblici che spettano a te",
        lang: "it",
        // Coerente con <meta name="theme-color"> di index.html: la UI è
        // scura, quindi l'app installata non deve avere un chrome blu.
        theme_color: "#04060d",
        // Splash dell'app installata: blu del marchio, lo stesso dello splash
        // HTML (`#splash` in index.html), così la transizione non ha salti.
        background_color: "#1a50d0",
        display: "standalone",
        start_url: "/",
        icons: [
          { src: "icon-192.png", sizes: "192x192", type: "image/png" },
          // Icona dedicata allo splash nativo Android: marchio completo su fondo
          // blu piatto, identico a background_color, così non appare un riquadro
          // e non c'è il doppio passaggio icona → logo. Il launcher usa le maskable.
          { src: "icon-splash.png", sizes: "512x512", type: "image/png" },
          // Variante maskable: stesso marchio con più margine, così il ritaglio
          // circolare/arrotondato di Android non tocca il glifo.
          {
            src: "icon-192-maskable.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "maskable",
          },
          {
            src: "icon-512-maskable.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        // Il catalogo (`data/bonuses.json`) viene precacheato a ogni deploy:
        // una sola strategia, nessun runtime caching che tenga una copia
        // parallela e potenzialmente più vecchia.
        globPatterns: ["**/*.{js,css,html,json}"],
        // Dati grezzi di import: 686 KB che il frontend non legge mai.
        // Il dataset ISTAT dei comuni (~93 KB gzip) è in un chunk a parte
        // caricato solo dal profilo: fuori dal precache, così il primo
        // caricamento non se lo scarica in background.
        globIgnores: ["**/data/incentivi_import.json", "**/comuni-*.js"],
        // Le pagine pubbliche le genera il Worker: il service worker non deve
        // rispondere con l'app, altrimenti la navigazione finisce sulla home.
        navigateFallbackDenylist: [/^\/bandi\//, /^\/bandi$/, /^\/sitemap\.xml$/, /^\/robots\.txt$/],
        // Il chunk dei comuni non è precacheato, ma una volta scaricato dal
        // profilo resta in cache: così l'autocomplete funziona anche offline.
        runtimeCaching: [
          {
            urlPattern: /\/assets\/comuni-[^/]+\.js$/,
            handler: "CacheFirst",
            options: {
              cacheName: "comuni-dataset",
              // Ogni deploy cambia l'hash del file, quindi le voci vecchie
              // sono morte: bastano poche copie e una scadenza lunga.
              expiration: { maxEntries: 3, maxAgeSeconds: 60 * 60 * 24 * 365 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: Number(process.env.PORT) || 3000,
    strictPort: false,
    proxy: {
      "/api": {
        target: "http://localhost:8001",
        changeOrigin: true,
      },
    },
  },
});
