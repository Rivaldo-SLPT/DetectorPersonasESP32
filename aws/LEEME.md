# Despliegue en AWS

```
ESP32 ──POST cada 0,5 s──▶ Lambda (Function URL) ──▶ DynamoDB (1 fila: "actual")
                                    ▲
Dashboard (S3) ──GET cada 0,5 s─────┘
```

Todo se hace desde la consola de AWS, en la misma región para todo (por ejemplo `us-east-1`).

## 1. Tabla DynamoDB

DynamoDB → *Crear tabla*:
- Nombre: `RadarEstado`
- Clave de partición: `id` (String)
- Configuración: *Bajo demanda* (On-demand)

## 2. Función Lambda

Lambda → *Crear función* → *Crear desde cero*:
- Nombre: `radar-estado` · Tiempo de ejecución: **Node.js 20.x** (o superior)
- Pega el contenido de `aws/lambda/index.mjs` en `index.mjs` y pulsa *Deploy*.
- *Configuración → Variables de entorno*:
  - `RADAR_KEY` = una clave larga inventada (la misma que `SECRET_AWS_CLAVE` en `secrets.h`)
  - `TABLA` = `RadarEstado`
- *Configuración → Permisos*: abre el rol y añade una política en línea que permita `dynamodb:GetItem` y `dynamodb:PutItem` sobre la tabla `RadarEstado`.

## 3. Function URL

*Configuración → URL de la función → Crear*:
- Tipo de autenticación: **NONE** (la escritura la protege `RADAR_KEY`; la lectura es pública)
- Activa **CORS**:
  - Allow origin: `*` (o el dominio del dashboard cuando lo tengas)
  - Allow methods: `GET`, `POST`
  - Allow headers: `content-type`, `x-radar-key`

Copia la URL (`https://xxxx.lambda-url.<región>.on.aws/`).

## 4. Firmware

En `DetectorPersonas/`, copia `secrets.example.h` como `secrets.h` y rellena:
- `WIFI_SSID` y `WIFI_PASSWORD` = el hotspot del teléfono
- `SECRET_AWS_URL` = la URL del paso 3
- `SECRET_AWS_CLAVE` = el valor de `RADAR_KEY`

Sube el sketch. En el monitor serie debe aparecer `AWS: enviando estado correctamente.`
El hotspot del teléfono necesita datos móviles para salir a internet.

## 5. Dashboard

1. En `dashboard-aws/`, copia `config.example.js` como `config.js` y pon `endpoint: "<la URL del paso 3>"`.
2. S3 → crea un bucket → sube `index.html`, `styles.css`, `app.js`, `config.js` →
   *Propiedades → Alojamiento de sitios web estáticos* → actívalo con `index.html`,
   desbloquea el acceso público y añade una política de bucket que permita `s3:GetObject` a todos.
   (Alternativa más sencilla: AWS Amplify Hosting → *Implementar sin Git* → arrastra la carpeta.)
3. Abre la URL del sitio. Sin endpoint, avisa de que falta la URL.

## Comprobación rápida

```bash
curl https://xxxx.lambda-url.us-east-1.on.aws/
```

Antes del primer envío devuelve 404 con `Todavía no ha llegado ningún dato del ESP32`; después, el JSON con `ts`.

## Coste

Cada pestaña abierta del dashboard hace unas 2 peticiones por segundo y el ESP32 otras 2.
Una demo de una hora son unas 15 000 invocaciones: entra de sobra en la capa gratuita
(1 millón al mes). No dejes el dashboard abierto días seguidos sin necesidad.
