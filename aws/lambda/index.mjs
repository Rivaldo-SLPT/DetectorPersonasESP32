// Lambda del Radar de presencia (Node.js 20+), publicada con una Function URL.
//   POST /  (ESP32)     → guarda el último estado. Exige la cabecera x-radar-key = RADAR_KEY.
//   GET  /  (dashboard) → devuelve el último estado con "ts" (hora de recepción, ms).
// Variables de entorno: RADAR_KEY (obligatoria), TABLA (por defecto "RadarEstado").
// El CORS se configura en la Function URL, no aquí (ver aws/LEEME.md).

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';

const db = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLA = process.env.TABLA || 'RadarEstado';
const ESTADOS = new Set(['libre', 'quieto', 'movimiento', 'calibrando']);
const NUMEROS = ['calib', 'ahora', 'senal', 'desplaz', 'umbralAlto', 'umbralBajo', 'umbralDesplaz', 'tasa', 'ocupadoMs'];

const responder = (status, cuerpo) => ({
  statusCode: status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(cuerpo),
});

export const handler = async (event) => {
  const metodo = event.requestContext?.http?.method || 'GET';

  if (metodo === 'GET') {
    const r = await db.send(new GetCommand({ TableName: TABLA, Key: { id: 'actual' } }));
    if (!r.Item) return responder(404, { error: 'Todavía no ha llegado ningún dato del ESP32' });
    const { id, ...estado } = r.Item;
    return responder(200, estado);
  }

  if (metodo === 'POST') {
    const clave = event.headers?.['x-radar-key'];
    if (!process.env.RADAR_KEY || clave !== process.env.RADAR_KEY) return responder(401, { error: 'Clave incorrecta' });

    let d;
    try {
      d = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString() : event.body || '');
    } catch {
      return responder(400, { error: 'El cuerpo no es JSON' });
    }
    if (!ESTADOS.has(d.estado)) return responder(400, { error: 'Estado desconocido' });

    // Solo se guardan los campos conocidos, como números
    const item = { id: 'actual', estado: d.estado, ts: Date.now() };
    for (const k of NUMEROS) item[k] = Number.isFinite(+d[k]) ? +d[k] : 0;

    await db.send(new PutCommand({ TableName: TABLA, Item: item }));
    return responder(200, { ok: true });
  }

  return responder(405, { error: 'Método no permitido' });
};
