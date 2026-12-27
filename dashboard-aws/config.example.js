// Plantilla: cópiala con el nombre "config.js" y pon tu URL. config.js está en .gitignore.
// Configuración del dashboard. Es el único archivo que hay que tocar al desplegar en AWS.
//
// endpoint: URL de la función Lambda que devuelve el último estado del ESP32 (ver aws/LEEME.md).
//           Va ENTRE COMILLAS. Sin ella, el dashboard avisa de que falta configurarla.
//
// Formato esperado (los mismos campos que /estado del firmware, más "ts"):
//   {
//     "estado": "libre" | "quieto" | "movimiento" | "calibrando",
//     "calib": 100,          // % de calibración
//     "ahora": 1,            // personas estimadas ahora (0..5)
//     "senal": 3.412,        // alteración rápida (movimiento)
//     "desplaz": 0.82,       // alteración sostenida (persona quieta)
//     "umbralAlto": 6.0, "umbralBajo": 4.0, "umbralDesplaz": 2.0,
//     "tasa": 48.0,          // lecturas CSI por segundo
//     "ocupadoMs": 0,        // tiempo desde la última entrada
//     "ts": 1763400000000    // cuándo se generó el dato (ms desde 1970, o texto ISO 8601)
//   }
// Sin "ts", el dashboard usa la hora a la que recibió el dato y no puede saber si el ESP32 se calló
// mientras el endpoint sigue respondiendo con el último valor guardado.

window.RADAR_CONFIG = {
  endpoint: "",
  intervaloMs: 500,     // cada cuánto se consulta el endpoint (el ESP32 envía cada 500 ms)
  datoViejoMs: 3000     // a partir de aquí se considera que el ESP32 no está enviando
};
