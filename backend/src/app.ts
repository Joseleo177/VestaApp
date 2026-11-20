import "reflect-metadata";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import routes from "./routes";
import { env } from "./config/env";
import { errorHandler } from "./middlewares/error.middleware";
import { rateLimit } from "./middlewares/rate-limit.middleware";

export function createApp() {
  const app = express();

  // En Vercel el edge reescribe X-Forwarded-For con la IP real del cliente;
  // sin esto todas las peticiones compartirían la IP del proxy en el limitador.
  if (process.env.VERCEL) app.set("trust proxy", true);

  app.use(helmet());

  // CORS_ORIGIN puede ser un string con URLs separadas por coma. Se tolera
  // escribirlas sin protocolo o con "/" final: "dominio.com" casa con
  // "https://dominio.com" (el navegador siempre manda el origen completo).
  const normalize = (o: string) => o.trim().toLowerCase().replace(/\/+$/, "");
  const allowedOrigins = env.corsOrigin
    .split(",")
    .map(normalize)
    .filter(Boolean);
  const isAllowed = (origin: string) => {
    const o = normalize(origin);
    const host = o.replace(/^https?:\/\//, "");
    return allowedOrigins.some((a) =>
      /^https?:\/\//.test(a) ? a === o : a === host
    );
  };
  app.use(
    cors({
      origin: (origin, cb) => {
        // Permitir requests sin origin (curl, Postman, server-to-server)
        if (!origin) return cb(null, true);
        if (isAllowed(origin)) return cb(null, true);
        cb(new Error(`CORS: origen no permitido — ${origin}`));
      },
      credentials: true,
      // El navegador guarda la respuesta del preflight (OPTIONS) en vez de
      // repetirlo antes de cada llamada: cada uno era otra ida al servidor.
      // Chrome la limita a 2 h.
      maxAge: 7200,
    })
  );
  app.use(express.json({ limit: "1mb" }));
  app.use(express.urlencoded({ extended: true, limit: "1mb" }));

  // Todas las rutas de la API bajo /api. El límite es holgado (varios vecinos
  // pueden compartir la IP del wifi del edificio); solo corta abusos.
  app.use("/api", rateLimit({ windowMs: 60_000, max: 300 }), routes);

  // Manejo central de errores (siempre al final).
  app.use(errorHandler);

  return app;
}
