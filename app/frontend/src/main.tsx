import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import App from "./App";
import { AuthProvider } from "./lib/authStore";
import { initAnalytics } from "./lib/analytics";
import "./index.css";

// Statistiche anonime: nessun cookie, solo sessionStorage. In sviluppo è spento.
initAnalytics();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      staleTime: 15_000,
    },
  },
});

const root = document.getElementById("root")!;

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <App />
        </AuthProvider>
      </QueryClientProvider>
    </BrowserRouter>
  </StrictMode>,
);

// Splash di index.html: dopo il primo frame dell'app resta un momento, così la
// scritta sotto al glifo ha il tempo di comparire, poi sfuma e si toglie dal DOM.
const SPLASH_HOLD_MS = 600;
const splash = document.getElementById("splash");
if (splash) {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      window.setTimeout(() => {
        splash.classList.add("is-hidden");
        window.setTimeout(() => splash.remove(), 400);
      }, SPLASH_HOLD_MS);
    });
  });
}
