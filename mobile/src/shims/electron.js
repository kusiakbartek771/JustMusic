// Zastępstwo modułu „electron” dla kodu współdzielonego z wersją na komputer (spotify.js).
// fetch w aplikacji na telefon idzie przez natywny HTTP Capacitora (bez ograniczeń CORS).
export const net = { fetch: (...a) => globalThis.fetch(...a) };
export const app = {};
