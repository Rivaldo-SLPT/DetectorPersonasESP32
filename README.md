# Radar de presencia con ESP32 y WiFi CSI

Detecta si hay alguien en una zona **sin cámara ni sensores en el cuerpo**: el ESP32 mide cómo cambia la señal WiFi (CSI) entre la placa y el hotspot de un teléfono. Distingue zona libre, persona quieta y movimiento, y muestra el resultado en un dashboard web.

![Dashboard con datos simulados](img/desktop.jpg)

## Cómo funciona

![Arquitectura](img/diag_arquitectura.png)

1. El ESP32 hace ping al teléfono cada 20 ms y lee el CSI de cada respuesta.
2. Al arrancar calibra con la zona vacía y calcula los umbrales.
3. Envía el estado cada 0,5 s a una función AWS Lambda, que lo guarda en DynamoDB.
4. El dashboard consulta la Lambda y muestra el estado.

El conteo es fiable para 0 o 1 persona; de 2 en adelante es una estimación.

## Carpetas

| Carpeta | Contenido |
|---|---|
| `DetectorPersonas/` | Firmware del ESP32 (Arduino) |
| `aws/` | Función Lambda y guía de despliegue |
| `dashboard-aws/` | Dashboard web (HTML, CSS y JS) |
| `img/` | Capturas y diagramas |

## Puesta en marcha

Las claves no están en el repositorio. Crea tus copias a partir de las plantillas:

| Copia | Con el nombre |
|---|---|
| `DetectorPersonas/secrets.example.h` | `DetectorPersonas/secrets.h` |
| `dashboard-aws/config.example.js` | `dashboard-aws/config.js` |

1. Prepara AWS siguiendo [aws/LEEME.md](aws/LEEME.md).
2. Rellena `secrets.h` con tu WiFi, la URL de la Lambda y la clave.
3. Abre `DetectorPersonas/DetectorPersonas.ino` en Arduino IDE, elige **ESP32 Dev Module** y súbelo. El hotspot debe estar en 2,4 GHz y con datos móviles.
4. Deja la zona vacía durante la calibración.
5. Pon la URL en `config.js` y abre o publica `dashboard-aws/`.
# DetectorPersonasESP32
