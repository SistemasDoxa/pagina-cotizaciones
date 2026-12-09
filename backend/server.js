// ============================================================
//  server.js — Backend Doxa Deportes
//  Las credenciales de Firebase NUNCA llegan al navegador.
// ============================================================
require("dotenv").config();

const express      = require("express");
const cors         = require("cors");
const admin        = require("firebase-admin");
const path         = require("path");
const { Resend } = require("resend");
const rateLimit    = require("express-rate-limit");
const compression  = require("compression");

// ── Cliente Resend ───────────────────────────────────────────
const resend = new Resend(process.env.RESEND_API_KEY);

// ── Inicializar Firebase Admin con variables de entorno ──────
admin.initializeApp({
  credential: admin.credential.cert(
    require("./serviceAccountKey.json")
  ),
  projectId: process.env.FIREBASE_PROJECT_ID,
});

const db = admin.firestore();

const app  = express();
const PORT = process.env.PORT || 3001;

// IP real del visitante (Render pasa la petición por su proxy)
app.set("trust proxy", true);

// ── Registro de visitas ──────────────────────────────────────
// Cada petición aparece en Render → Logs. Busca "[VISITA]".
app.use((req, res, next) => {
  const inicio = Date.now();
  res.on("finish", () => {
    console.log(
      `[VISITA] ${req.ip} ${req.method} ${req.originalUrl} ${res.statusCode} ` +
      `${res.getHeader("content-length") || "-"}b ${Date.now() - inicio}ms ` +
      `"${req.get("user-agent") || "-"}"`
    );
  });
  next();
});

// ── Bloqueo de bots que no necesitas ─────────────────────────
// Crawlers de IA y de SEO que descargan todo sin traerte clientes.
// Google y Bing NO están en la lista, así que tu página sigue apareciendo en buscadores.
const BOTS_BLOQUEADOS = /GPTBot|ChatGPT-User|ClaudeBot|anthropic-ai|CCBot|Bytespider|Amazonbot|PetalBot|AhrefsBot|SemrushBot|MJ12bot|DotBot|DataForSeoBot|Barkrowler|meta-externalagent|ImagesiftBot|Diffbot|Timpibot/i;
app.use((req, res, next) => {
  if (BOTS_BLOQUEADOS.test(req.get("user-agent") || "")) {
    return res.status(403).end();
  }
  next();
});

// ── Límite de peticiones por IP ──────────────────────────────
const sinAvisoProxy = { validate: { trustProxy: false } };

// Toda la API: máximo 100 peticiones por minuto por IP
app.use("/api/", rateLimit({ windowMs: 60 * 1000, max: 100, ...sinAvisoProxy }));

// Envío de pedidos: máximo 5 cada 15 minutos por IP
app.use("/api/pedidos", rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: { error: "Demasiadas solicitudes, intenta más tarde." },
  ...sinAvisoProxy,
}));

// ── Compresión (HTML, CSS, JS, JSON y modelos 3D .glb) ───────
app.use(compression({
  filter: (req, res) =>
    /\.glb$/i.test(req.path) || compression.filter(req, res),
}));

// ── Middleware ───────────────────────────────────────────────
app.use(cors({
  origin: process.env.FRONTEND_ORIGIN || "*",
  methods: ["GET", "POST"],
}));
app.use(express.json({ limit: "15mb" }));

// Catálogos alojados en Shopify (no gastan ancho de banda de Render)
const CATALOGOS = {
  "/catalogos/Catalogo-Genesis-26-27.pdf":
    "https://cdn.shopify.com/s/files/1/0364/6606/5452/files/Catalogo-Genesis-26-27.pdf?v=1796852160",
};
app.get(Object.keys(CATALOGOS), (req, res) => {
  res.redirect(301, CATALOGOS[req.path]);
});

// Servir el frontend estático
// Imágenes y modelos 3D se guardan 7 días en el navegador del visitante
app.use(express.static(path.join(__dirname, "../frontend"), {
  setHeaders: (res, filePath) => {
    if (/\.(webp|glb|png|jpe?g|svg|ico)$/i.test(filePath)) {
      res.setHeader("Cache-Control", "public, max-age=604800");
    }
  },
}));

// ── Helpers ──────────────────────────────────────────────────
function snap2arr(snapshot) {
  return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
}

// Evita que alguien meta HTML o enlaces falsos en los correos
function esc(valor) {
  return String(valor ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Colecciones de Firestore que NUNCA se pueden leer desde la página
// (contienen datos personales de clientes)
const COLECCIONES_PRIVADAS = ["pedidos"];

// ── Bloque HTML del encabezado rojo compartido ───────────────
const headerCorreo = `
  <div style="background:#c0392b;padding:20px;text-align:center">
    <h1 style="color:#fff;margin:0">Doxa Deportes</h1>
    <p style="color:#fff;margin:4px 0 0">Uniformes deportivos personalizados</p>
  </div>`;

const footerCorreo = `
  <div style="background:#f5f5f5;padding:12px;text-align:center;font-size:12px;color:#888">
    www.doxadeportes.com · @doxa.deportes · facebook.com/dep.DOXA
  </div>`;

// ── RUTAS API ────────────────────────────────────────────────

// GET /api/catalogo/:coleccion
app.get("/api/catalogo/:coleccion", async (req, res) => {
  try {
    if (COLECCIONES_PRIVADAS.includes(req.params.coleccion)) {
      return res.status(403).json({ error: "No permitido" });
    }
    const snap = await db.collection(req.params.coleccion).get();
    res.json(snap2arr(snap));
  } catch (err) {
    console.error("catalogo error:", err);
    res.status(500).json({ error: "Error al obtener catálogo" });
  }
});

// POST /api/precio
app.post("/api/precio", async (req, res) => {
  try {
    const { conjunto, talla, tela, trabajo, deporte } = req.body;
    if (!conjunto || !talla || !tela || !trabajo || !deporte) {
      return res.status(400).json({ error: "Faltan parámetros" });
    }

    let q = db.collection("precios")
      .where("conjunto_id", "==", conjunto)
      .where("talla",       "==", talla)
      .where("tela_id",     "==", tela)
      .where("trabajo_id",  "==", trabajo)
      .where("deporte_id",  "==", deporte);

    const snap = await q.get();
    if (snap.empty) return res.json(null);
    res.json({ id: snap.docs[0].id, ...snap.docs[0].data() });
  } catch (err) {
    console.error("precio error:", err);
    res.status(500).json({ error: "Error al consultar precio" });
  }
});

// POST /api/pedidos
app.post("/api/pedidos", async (req, res) => {
  try {
    const {
      conjunto, deporte, nombreConjunto,
      tela, trabajo, precioUnitario,
      tallas, totalPiezas, totalPrecio,
      nombre, email, telefono, nota,
      origen,
    } = req.body;

    // Validación básica
    if (!nombre || !email || !telefono) {
      return res.status(400).json({ error: "Faltan datos de contacto" });
    }
    if (!email.match(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)) {
      return res.status(400).json({ error: "Email inválido" });
    }
    if (!String(telefono).replace(/[\s\-\(\)]/g, "").match(/^\d{10,}$/)) {
      return res.status(400).json({ error: "Teléfono inválido" });
    }

    const pedido = {
      conjunto:       conjunto       || "",
      deporte:        deporte        || "",
      nombreConjunto: nombreConjunto || "",
      tela:           tela           || "",
      trabajo:        trabajo        || "",
      precioUnitario: Number(precioUnitario) || 0,
      tallas:         tallas         || {},
      totalPiezas:    Number(totalPiezas) || 0,
      totalPrecio:    Number(totalPrecio) || 0,
      nombre,
      email,
      telefono,
      nota:           nota           || "",
      origen:         origen         || "cotizacion",
      estado:         "pendiente",
      creadoEn:       admin.firestore.FieldValue.serverTimestamp(),
    };

    const ref = await db.collection("pedidos").add(pedido);

    // Versión segura de los datos para insertarlos en el HTML del correo
    const p = {
      nombre:         esc(pedido.nombre),
      email:          esc(pedido.email),
      telefono:       esc(pedido.telefono),
      nota:           esc(pedido.nota),
      nombreConjunto: esc(pedido.nombreConjunto),
      tela:           esc(pedido.tela),
      trabajo:        esc(pedido.trabajo),
    };

    // ── Enviar correo automático ─────────────────────────────
    try {
      const { pdfBase64, logoBase64 } = req.body;
      let htmlCorreo, subject, subjectInterno;

      // ── Template según origen ──────────────────────────────
      if (origen === "formulario-contacto") {

        // Correo simple para el formulario general de contacto
        subject        = "Doxa Deportes — Recibimos tu mensaje";
        subjectInterno = `[Nuevo contacto] ${p.nombre}`;

        htmlCorreo = `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto">
            ${headerCorreo}
            <div style="padding:28px 24px">
              <p style="font-size:15px">Hola <strong>${p.nombre}</strong>,</p>
              <p style="color:#444">Recibimos tu mensaje. En breve un asesor de Doxa se pondrá en contacto contigo.</p>

              <div style="background:#f9f9f9;border-left:4px solid #c0392b;padding:14px 18px;margin:20px 0;border-radius:4px">
                <p style="margin:0 0 6px;font-size:13px;color:#888;text-transform:uppercase;letter-spacing:.05em">Tu mensaje</p>
                <p style="margin:0;color:#222;font-size:15px">${p.nota}</p>
              </div>

              <table style="border-collapse:collapse;width:100%;margin-top:8px">
                <tr>
                  <td style="padding:6px 12px;border:1px solid #ddd;color:#666;width:40%"><strong>Teléfono</strong></td>
                  <td style="padding:6px 12px;border:1px solid #ddd">${p.telefono}</td>
                </tr>
                <tr>
                  <td style="padding:6px 12px;border:1px solid #ddd;color:#666"><strong>Correo</strong></td>
                  <td style="padding:6px 12px;border:1px solid #ddd">${p.email}</td>
                </tr>
              </table>

              <p style="margin-top:24px;color:#555">¡Gracias por contactarnos! Encontraremos la solución que tu equipo necesita.</p>
            </div>
            ${footerCorreo}
          </div>`;

      } else {

        // Correo completo de cotización (comportamiento original)
        subject        = `Doxa Deportes — Cotización recibida: ${p.nombreConjunto}`;
        subjectInterno = `[Nuevo pedido] ${p.nombreConjunto} — ${p.nombre}`;

        const tallasHTML = Object.entries(pedido.tallas)
          .map(([t, c]) => `<tr>
            <td style="padding:5px 12px;border:1px solid #ddd">Talla ${esc(t)}</td>
            <td style="padding:5px 12px;border:1px solid #ddd">${esc(c)} pieza${c > 1 ? "s" : ""}</td>
          </tr>`).join("");

        htmlCorreo = `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:auto">
            ${headerCorreo}
            <div style="padding:24px">
              <p>Hola <strong>${p.nombre}</strong>,</p>
              <p>Recibimos tu cotización. Aquí está el resumen:</p>
              <table style="border-collapse:collapse;width:100%">
                <tr><td style="padding:5px 12px;border:1px solid #ddd"><strong>Conjunto</strong></td>
                    <td style="padding:5px 12px;border:1px solid #ddd">${p.nombreConjunto}</td></tr>
                <tr><td style="padding:5px 12px;border:1px solid #ddd"><strong>Tela</strong></td>
                    <td style="padding:5px 12px;border:1px solid #ddd">${p.tela}</td></tr>
                <tr><td style="padding:5px 12px;border:1px solid #ddd"><strong>Trabajo</strong></td>
                    <td style="padding:5px 12px;border:1px solid #ddd">${p.trabajo}</td></tr>
                ${tallasHTML}
                <tr><td style="padding:5px 12px;border:1px solid #ddd"><strong>Total piezas</strong></td>
                    <td style="padding:5px 12px;border:1px solid #ddd">${pedido.totalPiezas}</td></tr>
                ${pedido.precioUnitario > 0 ? `
                <tr><td style="padding:5px 12px;border:1px solid #ddd"><strong>Precio unitario</strong></td>
                    <td style="padding:5px 12px;border:1px solid #ddd">$${pedido.precioUnitario.toFixed(2)}</td></tr>
                <tr><td style="padding:5px 12px;border:1px solid #ddd"><strong>Total estimado</strong></td>
                    <td style="padding:5px 12px;border:1px solid #ddd"><strong>$${pedido.totalPrecio.toFixed(2)}</strong></td></tr>
                ` : ""}
                ${pedido.nota ? `
                <tr><td style="padding:5px 12px;border:1px solid #ddd"><strong>Nota</strong></td>
                    <td style="padding:5px 12px;border:1px solid #ddd">${p.nota}</td></tr>` : ""}
              </table>
              <p style="margin-top:20px">En breve nos pondremos en contacto al número <strong>${p.telefono}</strong>.</p>
              <p>¡Gracias por confiar en Doxa Deportes!</p>
            </div>
            ${footerCorreo}
          </div>`;
      }

      // Adjuntos (solo aplican para cotizaciones con diseño)
      const attachments = [];
      if (pdfBase64) {
        attachments.push({
          filename:    `Doxa_Diseño_${(pedido.nombreConjunto || "uniforme").replace(/\s+/g, "_")}.pdf`,
          content:     pdfBase64.replace(/^data:application\/pdf;base64,/, ""),
          encoding:    "base64",
          contentType: "application/pdf",
        });
      }
      if (logoBase64) {
        const ext = logoBase64.startsWith("data:image/png") ? "png" : "jpg";
        attachments.push({
          filename:    `logo_equipo.${ext}`,
          content:     logoBase64.replace(/^data:[^;]+;base64,/, ""),
          encoding:    "base64",
          contentType: ext === "png" ? "image/png" : "image/jpeg",
        });
      }

      // ── Preparar adjuntos para Resend ───────────────────────
      const resendAttachments = attachments.map(a => ({
        filename: a.filename,
        content:  a.content,
      }));

      // Correo al cliente
      await resend.emails.send({
        from:        `Doxa Deportes <sistema@cotizaciones.doxadeportes.com>`,
        to:          pedido.email,
        subject,
        html:        htmlCorreo,
        attachments: resendAttachments,
      });

      // Copia interna
      if (process.env.MAIL_INTERNO) {
        await resend.emails.send({
          from:        `Doxa Web <sistema@cotizaciones.doxadeportes.com>`,
          to:          process.env.MAIL_INTERNO,
          subject:     subjectInterno,
          html:        `<p><strong>ID Firestore:</strong> ${ref.id}</p><p><strong>Teléfono:</strong> ${p.telefono}</p>` + htmlCorreo,
          attachments: resendAttachments,
        });
      }

    } catch (mailErr) {
      console.error("⚠️  Error enviando correo:", mailErr.message);
    }
    // ── Fin correo ───────────────────────────────────────────

    res.json({ id: ref.id, ok: true });
  } catch (err) {
    console.error("pedidos error:", err);
    res.status(500).json({ error: "Error al guardar pedido" });
  }
});

// Cualquier ruta no-API → servir el index.html del frontend
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "../frontend/index.html"));
});

// ── Arrancar ─────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅  Servidor Doxa corriendo en http://localhost:${PORT}`);
  console.log(`   Firebase project: ${process.env.FIREBASE_PROJECT_ID}`);
});