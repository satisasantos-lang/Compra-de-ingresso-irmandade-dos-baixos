
const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");
const QRCode = require("qrcode");
const { MercadoPagoConfig, Preference, Payment } = require("mercadopago");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const SITE_URL = process.env.SITE_URL;
const PRECO_INGRESSO = 25;

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL
    ? { rejectUnauthorized: false }
    : false
});

const mpClient = process.env.MP_ACCESS_TOKEN
  ? new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN })
  : null;

const preferenceClient = mpClient ? new Preference(mpClient) : null;
const paymentClient = mpClient ? new Payment(mpClient) : null;

async function prepararBanco() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      total NUMERIC(10,2) NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      payment_id TEXT UNIQUE,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS tickets (
      id UUID PRIMARY KEY,
      order_id UUID NOT NULL REFERENCES orders(id),
      token TEXT NOT NULL UNIQUE,
      used_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
}

app.get("/api/health", (req, res) => {
  res.json({ status: "online" });
});

app.post("/api/orders", async (req, res) => {
  try {
    if (!preferenceClient || !SITE_URL) {
      return res.status(503).json({
        error: "Pagamento ainda não configurado."
      });
    }

    const { nome, telefone, email, quantidade } = req.body;

    const qtd = Number(quantidade);

    if (
      typeof nome !== "string" ||
      typeof telefone !== "string" ||
      typeof email !== "string" ||
      !nome.trim() ||
      !telefone.trim() ||
      !email.trim() ||
      !Number.isInteger(qtd) ||
      qtd < 1 ||
      qtd > 10
    ) {
      return res.status(400).json({
        error: "Confira os dados informados."
      });
    }

    const id = crypto.randomUUID();
    const total = Number((qtd * PRECO_INGRESSO).toFixed(2));

    await pool.query(
      `INSERT INTO orders
       (id, name, phone, email, quantity, total)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [id, nome.trim(), telefone.trim(), email.trim(), qtd, total]
    );

    const preference = await preferenceClient.create({
      body: {
        items: [{
          id: "ingresso-irmandade",
          title: "Ingresso - Irmandade dos Baixos",
          quantity: qtd,
          unit_price: PRECO_INGRESSO,
          currency_id: "BRL"
        }],
        payer: {
          name: nome.trim(),
          email: email.trim()
        },
        external_reference: id,
        back_urls: {
          success: `${SITE_URL}/?pagamento=sucesso`,
          failure: `${SITE_URL}/?pagamento=falhou`,
          pending: `${SITE_URL}/?pagamento=pendente`
        },
        auto_return: "approved",
        notification_url: `${SITE_URL}/api/webhooks/mercadopago`
      }
    });

    res.json({ checkoutUrl: preference.init_point });
  } catch (error) {
    console.error("Erro ao criar pedido:", error.message);
    res.status(500).json({
      error: "Não foi possível iniciar o pagamento."
    });
  }
});

function assinaturaValida(req, paymentId) {
  const secret = process.env.MP_WEBHOOK_SECRET;
  const signature = req.headers["x-signature"];
  const requestId = req.headers["x-request-id"];

  if (!secret || !signature || !requestId || !paymentId) {
    return false;
  }

  const partes = Object.fromEntries(
    signature.split(",").map(parte => {
      const [chave, valor] = parte.trim().split("=");
      return [chave, valor];
    })
  );

  if (!partes.ts || !partes.v1) return false;

  const manifest =
    `id:${paymentId};request-id:${requestId};ts:${partes.ts};`;

  const esperado = crypto
    .createHmac("sha256", secret)
    .update(manifest)
    .digest("hex");

  const recebido = Buffer.from(partes.v1, "hex");
  const calculado = Buffer.from(esperado, "hex");

  return recebido.length === calculado.length &&
    crypto.timingSafeEqual(recebido, calculado);
}

app.post("/api/webhooks/mercadopago", async (req, res) => {
  try {
    const paymentId = String(
      req.query["data.id"] ||
      req.body?.data?.id ||
      ""
    );

    if (!assinaturaValida(req, paymentId)) {
      return res.sendStatus(401);
    }

    const pagamento = await paymentClient.get({
      id: paymentId
    });

    if (pagamento.status !== "approved") {
      return res.sendStatus(200);
    }

    const orderId = pagamento.external_reference;

    if (!orderId) return res.sendStatus(200);

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const resultado = await client.query(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId]
      );

      const pedido = resultado.rows[0];

      if (!pedido) {
        await client.query("ROLLBACK");
        return res.sendStatus(200);
      }

      if (
        Number(pagamento.transaction_amount) !== Number(pedido.total) ||
        pagamento.currency_id !== "BRL"
      ) {
        await client.query("ROLLBACK");
        return res.sendStatus(200);
      }

      if (pedido.status !== "approved") {
        await client.query(
          `UPDATE orders
           SET status = 'approved', payment_id = $2
           WHERE id = $1`,
          [orderId, String(paymentId)]
        );

        for (let i = 0; i < pedido.quantity; i++) {
          await client.query(
            `INSERT INTO tickets (id, order_id, token)
             VALUES ($1, $2, $3)
             ON CONFLICT DO NOTHING`,
            [
              crypto.randomUUID(),
              orderId,
              crypto.randomBytes(32).toString("hex")
            ]
          );
        }
      }

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    res.sendStatus(200);
  } catch (error) {
    console.error("Erro no webhook:", error.message);
    res.sendStatus(500);
  }
});

app.get("/api/tickets/:token/qr", async (req, res) => {
  try {
    const resultado = await pool.query(
      `SELECT t.token, o.status
       FROM tickets t
       JOIN orders o ON o.id = t.order_id
       WHERE t.token = $1`,
      [req.params.token]
    );

    if (!resultado.rows.length ||
        resultado.rows[0].status !== "approved") {
      return res.sendStatus(404);
    }

    const imagem = await QRCode.toBuffer(
      `${SITE_URL}/ingresso.html?token=${req.params.token}`
    );

    res.type("png").send(imagem);
  } catch (error) {
    console.error(error.message);
    res.sendStatus(500);
  }
});

app.post("/api/admin/validate", async (req, res) => {
  try {
    const senha = process.env.ADMIN_PASSWORD;

    if (!senha || req.headers["x-admin-password"] !== senha) {
      return res.sendStatus(401);
    }

    const { token } = req.body;

    if (typeof token !== "string" || !token) {
      return res.status(400).json({ error: "QR Code inválido." });
    }

    const resultado = await pool.query(
      `UPDATE tickets t
       SET used_at = NOW()
       FROM orders o
       WHERE t.order_id = o.id
         AND t.order_id = o.id
         AND t.token = $1
         AND t.used_at IS NULL
         AND o.status = 'approved'
       RETURNING t.id`,
      [token]
    );

    if (!resultado.rowCount) {
      return res.status(409).json({
        valid: false,
        message: "Ingresso inválido ou já utilizado."
      });
    }

    res.json({
      valid: true,
      message: "Ingresso válido! Entrada liberada."
    });
  } catch (error) {
    console.error(error.message);
    res.sendStatus(500);
  }
});

async function iniciar() {
  await prepararBanco();

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Servidor iniciado na porta ${PORT}`);
  });
}

iniciar().catch(error => {
  console.error("Não foi possível iniciar o servidor:", error);
  process.exit(1);
});
