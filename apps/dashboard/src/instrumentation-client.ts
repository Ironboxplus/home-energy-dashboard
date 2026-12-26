import { reportBrowserObservation } from "@/features/realtime/browser-observability";

window.addEventListener("error", () => reportBrowserObservation("client_error", "stream", 0));
window.addEventListener("unhandledrejection", () => reportBrowserObservation("client_error", "stream", 0));
