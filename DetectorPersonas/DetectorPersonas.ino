#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include "ping/ping_sock.h"   // ping ICMP continuo de ESP-IDF
#include "lwip/ip_addr.h"
#include <esp_wifi.h>
#include <math.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "secrets.h"           // claves: copia secrets.example.h como secrets.h

// ======================= Configuración =======================
// Hotspot del teléfono (Samsung): debe estar en banda 2.4 GHz
const char *ssid     = WIFI_SSID;
const char *password = WIFI_PASSWORD;
IPAddress ipEmisor; // se toma automáticamente del teléfono (puerta de enlace) al conectar

// Envío a AWS (ver aws/LEEME.md). El hotspot debe tener datos móviles para salir a internet.
const char *AWS_URL   = SECRET_AWS_URL; // URL de la función Lambda
const char *AWS_CLAVE = SECRET_AWS_CLAVE;                         // igual que RADAR_KEY en la Lambda
const unsigned long INTERVALO_ENVIO_MS = 500;    // un estado cada medio segundo

// Ping ICMP al teléfono: cada respuesta del teléfono genera una lectura CSI.
const uint32_t INTERVALO_PING_MS = 20;           // 20 ms = ~50 lecturas por segundo
const unsigned long TIMEOUT_CONEXION_MS = 20000; // si no conecta, se reinicia
const unsigned long REINTENTO_WIFI_MS = 5000;

// Reporte continuo por el monitor serie
const unsigned long INTERVALO_REPORTE_MS = 500;  // una línea de estado cada medio segundo

const int   VENTANA = 15;               // muestras para media y desviación (~0.3 s a 50 lecturas/s)
const int   MUESTRAS_CALIBRACION = 200; // por cada fase de calibración (~4 s a 50 lecturas/s)
const float TASA_MINIMA = 10.0;         // por debajo de esto se avisa

// Sensibilidad al MOVIMIENTO: umbral = ruidoMedio + K_SENSIBILIDAD * ruidoStd
// Súbelo si detecta fantasmas, bájalo si no te detecta al pasar.
const float K_SENSIBILIDAD = 6.0;
const float UMBRAL_MINIMO  = 2.0;       // margen mínimo sobre el ruido (unidades de amplitud)

// Sensibilidad a una persona QUIETA: cuánto se desplaza la señal media respecto a la zona vacía.
// Bájalo si al quedarte quieto pasa a "libre"; súbelo si marca presencia con la zona vacía.
const float K_QUIETO = 5.0;
const float TAU_MEDIA_LENTA_S = 1.0;    // suavizado de la señal para detectar presencia quieta

// Salida de la zona
const unsigned long TIEMPO_CALMA_SALIDA_MS = 2500; // tiempo seguido sin alteración para decir "libre"
// Si es > 0, una alteración más larga que esto se toma como cambio del entorno y se recalibra.
// 0 = desactivado: una persona quieta se mantiene detectada indefinidamente.
const unsigned long TIEMPO_MAX_OCUPADO_MS = 0;
const float TAU_BASE_S = 120.0;         // adaptación de la línea base a cambios lentos (solo con la zona libre)

// Estimación de cuántas personas hay AHORA en la zona (aproximada, según la intensidad).
// Súbelo si estima de más; bájalo si con 2 personas siempre marca 1.
const float FACTOR_PERSONA_EXTRA = 1.0;
const int   MAX_PERSONAS_AHORA = 5;
const int   MUESTRAS_CAMBIO_AHORA = 10; // lecturas seguidas iguales para cambiar el valor (~0.2 s)

// ======================= Estado compartido con el callback =======================
static QueueHandle_t colaCSI = nullptr;
static uint8_t bssidEmisor[6];
static volatile bool bssidValido = false;

// ======================= Estadística simple =======================
struct Estadistica {
  double suma = 0, sumaCuad = 0;
  int n = 0;
  void agregar(float x) { suma += x; sumaCuad += (double)x * x; n++; }
  float media() const { return n ? suma / n : 0; }
  float desviacion() const {
    if (!n) return 0;
    double m = suma / n, v = sumaCuad / n - m * m;
    return v > 0 ? sqrt(v) : 0;
  }
  void reiniciar() { suma = sumaCuad = 0; n = 0; }
};

// ======================= Estado de la detección (solo loop) =======================
enum Estado { CALIB_BASE, CALIB_RUIDO, LIBRE, OCUPADO };
Estado estado = CALIB_BASE;

esp_ping_handle_t pingHandle = nullptr;
int personasAhora = 0;   // AHORA: personas estimadas en la zona en este momento
int candidatoAhora = 0;
int repeticionesCandidato = 0;

float ventana[VENTANA];
int idxVentana = 0;
int muestrasEnVentana = 0;
float mediaLenta = 0;
bool mediaLentaIniciada = false;
unsigned long ultimaMuestraMs = 0;

float promedioBase = 0;
Estadistica statsBase, statsMetrica, statsDesplaz, statsDesv;
float ruidoMedioCalib = 0;
float umbralAlto = 0, umbralBajo = 0, umbralDesplaz = 0, umbralMovimiento = 0;

// Últimos valores medidos (para el reporte)
float ultimaMetrica = 0, ultimoDesplaz = 0, ultimaDesv = 0;

unsigned long inicioOcupado = 0;
unsigned long inicioCalma = 0;
unsigned long inicioCalibRuido = 0;
unsigned long ultimoReporte = 0;

unsigned long ultimoReintentoWifi = 0;
bool avisoDesconexion = false;

// Envío a AWS: el loop deja aquí la última foto del estado y una tarea aparte la sube.
// La cola tiene un solo hueco y se sobrescribe: siempre se envía lo más reciente.
struct EstadoJSON { char texto[320]; };
static QueueHandle_t colaEnvio = nullptr;
unsigned long ultimoEnvio = 0;

unsigned long muestrasRecibidas = 0;
unsigned long inicioConteoTasa = 0;
float tasaActual = 0;   // lecturas CSI por segundo, medida en vivo

// ======================= Callback CSI (tarea WiFi) =======================
// Solo calcula la amplitud y la encola: nada de Serial ni lógica pesada aquí.
void csiCallback(void *ctx, wifi_csi_info_t *info) {
  if (!info || !info->buf || info->len < 2) return;
  if (!bssidValido || memcmp(info->mac, bssidEmisor, 6) != 0) return; // solo tramas del emisor

  const int8_t *datos = (const int8_t *)info->buf;
  int pares = info->len / 2;
  if (pares > 64) pares = 64; // LLTF: 64 subportadoras

  float suma = 0;
  int validas = 0;
  for (int i = 0; i < pares; i++) {
    // Excluir DC (0) y subportadoras de guarda (27..37), siempre ~0
    if (i == 0 || (i >= 27 && i <= 37)) continue;
    int imag = datos[i * 2];     // ESP-IDF: primero imaginaria,
    int real = datos[i * 2 + 1]; // luego real
    suma += sqrtf((float)(real * real + imag * imag));
    validas++;
  }
  if (validas == 0) return;

  float amplitud = suma / validas;
  xQueueSend(colaCSI, &amplitud, 0); // si la cola está llena, se descarta la muestra
}

// ======================= Reporte =======================
const char *situacion() {
  if (estado == LIBRE) return "libre";
  return ultimaDesv > umbralMovimiento ? "en movimiento" : "quieto";
}

void mostrarEstado(const char *evento) {
  Serial.printf("[%lu ms] AHORA: %d | %-13s | senal %6.2f | desplaz %6.2f",
                millis(), personasAhora, situacion(), ultimaMetrica, ultimoDesplaz);
  if (evento) Serial.printf(" | %s", evento);
  Serial.println();
}

// Cuántas personas sugiere la intensidad de la alteración (mínimo 1 si hay alteración)
int estimarPersonas(float metrica) {
  float margen = (umbralAlto - ruidoMedioCalib) * FACTOR_PERSONA_EXTRA;
  if (margen <= 0 || metrica <= umbralAlto) return 1;
  int n = 1 + (int)((metrica - umbralAlto) / margen);
  return n > MAX_PERSONAS_AHORA ? MAX_PERSONAS_AHORA : n;
}

// Cambia "AHORA" solo si la nueva estimación se repite varias lecturas seguidas
void actualizarAhora(int estimado) {
  if (estimado == personasAhora) {
    repeticionesCandidato = 0;
    return;
  }
  if (estimado == candidatoAhora) {
    repeticionesCandidato++;
  } else {
    candidatoAhora = estimado;
    repeticionesCandidato = 1;
  }
  if (repeticionesCandidato >= MUESTRAS_CAMBIO_AHORA) {
    personasAhora = estimado;
    repeticionesCandidato = 0;
    mostrarEstado("Cambio en la zona");
  }
}

// ======================= Procesado de muestras =======================
void procesarMuestra(float amplitud) {
  unsigned long ahora = millis();
  float dt = ultimaMuestraMs ? (ahora - ultimaMuestraMs) / 1000.0f : 0.02f;
  if (dt > 1.0f) dt = 1.0f;
  ultimaMuestraMs = ahora;

  ventana[idxVentana] = amplitud;
  idxVentana = (idxVentana + 1) % VENTANA;
  if (muestrasEnVentana < VENTANA) {
    muestrasEnVentana++;
    if (muestrasEnVentana < VENTANA) return;
  }

  float media = 0;
  for (int i = 0; i < VENTANA; i++) media += ventana[i];
  media /= VENTANA;
  float var = 0;
  for (int i = 0; i < VENTANA; i++) var += (ventana[i] - media) * (ventana[i] - media);
  float desv = sqrtf(var / VENTANA);

  // Señal suavizada (~1 s): revela una persona quieta, que desplaza la señal sin hacerla fluctuar
  if (!mediaLentaIniciada) {
    mediaLenta = media;
    mediaLentaIniciada = true;
  }
  mediaLenta += (dt / (TAU_MEDIA_LENTA_S + dt)) * (media - mediaLenta);

  float metrica = fabsf(media - promedioBase) + desv;  // alteración rápida (movimiento)
  float desplaz = fabsf(mediaLenta - promedioBase);    // alteración sostenida (presencia quieta)
  ultimaMetrica = metrica;
  ultimoDesplaz = desplaz;
  ultimaDesv = desv;

  switch (estado) {
    case CALIB_BASE: {
      statsBase.agregar(media);
      if (statsBase.n % 50 == 0) {
        Serial.printf("Calibrando linea base... %d/%d\n", statsBase.n, MUESTRAS_CALIBRACION);
      }
      if (statsBase.n >= MUESTRAS_CALIBRACION) {
        promedioBase = statsBase.media();
        mediaLenta = promedioBase;
        estado = CALIB_RUIDO;
        inicioCalibRuido = ahora;
        Serial.printf("Linea base: %.2f. Midiendo ruido...\n", promedioBase);
      }
      return;
    }

    case CALIB_RUIDO: {
      statsMetrica.agregar(metrica);
      statsDesplaz.agregar(desplaz);
      statsDesv.agregar(desv);
      if (statsMetrica.n % 50 == 0) {
        Serial.printf("Midiendo ruido... %d/%d\n", statsMetrica.n, MUESTRAS_CALIBRACION);
      }
      if (statsMetrica.n >= MUESTRAS_CALIBRACION) {
        ruidoMedioCalib = statsMetrica.media();
        float margen = K_SENSIBILIDAD * statsMetrica.desviacion();
        if (margen < UMBRAL_MINIMO) margen = UMBRAL_MINIMO;
        umbralAlto = ruidoMedioCalib + margen;
        umbralBajo = ruidoMedioCalib + margen * 0.5f; // histéresis

        float margenDesplaz = K_QUIETO * statsDesplaz.desviacion();
        if (margenDesplaz < UMBRAL_MINIMO * 0.5f) margenDesplaz = UMBRAL_MINIMO * 0.5f;
        umbralDesplaz = statsDesplaz.media() + margenDesplaz;

        umbralMovimiento = statsDesv.media() + 3.0f * statsDesv.desviacion();

        float segundos = (ahora - inicioCalibRuido) / 1000.0f;
        float tasa = segundos > 0 ? statsMetrica.n / segundos : 0;
        Serial.printf("Umbral movimiento: entrada %.2f, salida %.2f | umbral persona quieta: %.2f\n",
                      umbralAlto, umbralBajo, umbralDesplaz);
        Serial.printf("Lecturas CSI: %.1f por segundo\n", tasa);
        if (tasa < TASA_MINIMA) {
          Serial.println("AVISO: muy pocas lecturas CSI por segundo. El telefono casi no responde.");
        }
        Serial.println("Calibracion completa. Radar activo.");
        estado = LIBRE;
        mostrarEstado("Inicio");
      }
      return;
    }

    case LIBRE: {
      if (metrica > umbralAlto || desplaz > umbralDesplaz) {
        estado = OCUPADO;
        inicioOcupado = ahora;
        inicioCalma = 0;
        personasAhora = estimarPersonas(metrica);
        candidatoAhora = personasAhora;
        repeticionesCandidato = 0;
        mostrarEstado(">> Presencia detectada");
      } else {
        // Seguir derivas lentas del entorno solo mientras no hay nadie
        promedioBase += (dt / TAU_BASE_S) * (media - promedioBase);
      }
      return;
    }

    case OCUPADO: {
      bool hayMovimiento = metrica > umbralBajo;
      bool hayPresencia = hayMovimiento || desplaz > umbralDesplaz;

      if (hayPresencia) {
        inicioCalma = 0;
        if (hayMovimiento) actualizarAhora(estimarPersonas(metrica));
        // Quieto: se mantiene el último valor de AHORA

        if (TIEMPO_MAX_OCUPADO_MS > 0 && ahora - inicioOcupado > TIEMPO_MAX_OCUPADO_MS) {
          promedioBase = media;
          mediaLenta = media;
          personasAhora = 0;
          estado = LIBRE;
          mostrarEstado("Reajuste de linea base");
        }
      } else {
        if (inicioCalma == 0) {
          inicioCalma = ahora;
        } else if (ahora - inicioCalma >= TIEMPO_CALMA_SALIDA_MS) {
          personasAhora = 0;
          estado = LIBRE;
          mostrarEstado("<< Zona libre");
        }
      }
      return;
    }
  }
}

// ======================= WiFi / CSI =======================
bool comprobar(esp_err_t err, const char *que) {
  if (err != ESP_OK) {
    Serial.printf("Error en %s: %s\n", que, esp_err_to_name(err));
    return false;
  }
  return true;
}

void guardarDatosEmisor() {
  bssidValido = false;
  memcpy(bssidEmisor, WiFi.BSSID(), 6);
  ipEmisor = WiFi.gatewayIP();
  bssidValido = true;
  Serial.print("Emisor (telefono): IP ");
  Serial.print(ipEmisor);
  Serial.print(", MAC ");
  Serial.println(WiFi.BSSIDstr());
}

void conectarWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(ssid, password);
  Serial.print("Conectando al emisor");
  unsigned long inicio = millis();
  while (WiFi.status() != WL_CONNECTED) {
    if (millis() - inicio > TIMEOUT_CONEXION_MS) {
      Serial.println("\nNo se pudo conectar. Reiniciando...");
      delay(100);
      ESP.restart();
    }
    delay(500);
    Serial.print(".");
  }
  WiFi.setSleep(false); // sin ahorro de energía: no perder paquetes (y lecturas CSI)
  Serial.println("\nConectado al hotspot.");
  guardarDatosEmisor();
}

void configurarCSI() {
  wifi_csi_config_t csi_config = {
      .lltf_en           = true,
      .htltf_en          = true,
      .stbc_htltf2_en    = true,
      .ltf_merge_en      = true,
      .channel_filter_en = true,
      .manu_scale        = false,
      .shift             = false,
  };

  bool ok = comprobar(esp_wifi_set_csi_config(&csi_config), "esp_wifi_set_csi_config")
         && comprobar(esp_wifi_set_csi_rx_cb(&csiCallback, NULL), "esp_wifi_set_csi_rx_cb")
         && comprobar(esp_wifi_set_csi(true), "esp_wifi_set_csi");
  if (!ok) {
    Serial.println("No se pudo activar CSI. Reiniciando...");
    delay(1000);
    ESP.restart();
  }
}

// Ping ICMP continuo al teléfono, gestionado por una tarea propia de ESP-IDF
void detenerPing() {
  if (pingHandle) {
    esp_ping_stop(pingHandle);
    esp_ping_delete_session(pingHandle);
    pingHandle = nullptr;
  }
}

void iniciarPing() {
  detenerPing();

  esp_ping_config_t cfg = ESP_PING_DEFAULT_CONFIG();
  cfg.count = ESP_PING_COUNT_INFINITE;
  cfg.interval_ms = INTERVALO_PING_MS;
  cfg.timeout_ms = 1000;
  cfg.data_size = 1;               // paquetes mínimos
  cfg.task_stack_size = 4096;
  IP_ADDR4(&cfg.target_addr, ipEmisor[0], ipEmisor[1], ipEmisor[2], ipEmisor[3]);

  esp_ping_callbacks_t callbacks = {}; // sin callbacks: solo nos interesa el tráfico de respuesta
  if (comprobar(esp_ping_new_session(&cfg, &callbacks, &pingHandle), "esp_ping_new_session")) {
    comprobar(esp_ping_start(pingHandle), "esp_ping_start");
  }
}

void vigilarConexion() {
  if (!avisoDesconexion) {
    Serial.println("Conexion perdida con el emisor. Reintentando...");
    avisoDesconexion = true;
    bssidValido = false;
    detenerPing();
  }
  if (millis() - ultimoReintentoWifi >= REINTENTO_WIFI_MS) {
    ultimoReintentoWifi = millis();
    WiFi.reconnect();
  }
}

// ======================= Envío a AWS =======================
const char *estadoTexto() {
  if (estado == CALIB_BASE || estado == CALIB_RUIDO) return "calibrando";
  if (estado == LIBRE) return "libre";
  return ultimaDesv > umbralMovimiento ? "movimiento" : "quieto";
}

// Foto del estado en JSON (mismos campos que el antiguo /estado). La hora "ts" la pone la Lambda al recibirlo.
void prepararEnvio() {
  float calib = 100;
  if (estado == CALIB_BASE)  calib = 50.0f * statsBase.n / MUESTRAS_CALIBRACION;
  if (estado == CALIB_RUIDO) calib = 50.0f + 50.0f * statsMetrica.n / MUESTRAS_CALIBRACION;
  unsigned long ocupadoMs = (estado == OCUPADO) ? millis() - inicioOcupado : 0;

  EstadoJSON e;
  snprintf(e.texto, sizeof(e.texto),
           "{\"estado\":\"%s\",\"calib\":%.0f,\"ahora\":%d,\"senal\":%.3f,\"desplaz\":%.3f,"
           "\"umbralAlto\":%.3f,\"umbralBajo\":%.3f,\"umbralDesplaz\":%.3f,"
           "\"tasa\":%.1f,\"ocupadoMs\":%lu}",
           estadoTexto(), calib, personasAhora, ultimaMetrica, ultimoDesplaz,
           umbralAlto, umbralBajo, umbralDesplaz, tasaActual, ocupadoMs);
  xQueueOverwrite(colaEnvio, &e);
}

// Tarea en el núcleo 0: el POST HTTPS puede tardar cientos de ms y no debe frenar el loop,
// que tiene que vaciar la cola CSI (~50 lecturas/s) sin perder muestras.
void tareaEnvio(void *) {
  WiFiClientSecure cliente;
  // Sin comprobar el certificado del servidor: la clave protege la escritura y los datos no son
  // sensibles. Para validarlo, usa cliente.setCACert(<Amazon Root CA 1 en PEM>).
  cliente.setInsecure();
  HTTPClient http;
  http.setReuse(true);       // mantener la conexión TLS abierta entre envíos
  http.setTimeout(4000);

  EstadoJSON e;
  int fallosSeguidos = 0;
  bool avisadoOk = false;
  for (;;) {
    if (xQueueReceive(colaEnvio, &e, portMAX_DELAY) != pdTRUE) continue;
    if (WiFi.status() != WL_CONNECTED) continue;

    int codigo = -1;
    if (http.begin(cliente, AWS_URL)) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("x-radar-key", AWS_CLAVE);
      codigo = http.POST((uint8_t *)e.texto, strlen(e.texto));
      http.end();
    }

    if (codigo >= 200 && codigo < 300) {
      if (!avisadoOk || fallosSeguidos > 0) Serial.println("AWS: enviando estado correctamente.");
      avisadoOk = true;
      fallosSeguidos = 0;
    } else {
      fallosSeguidos++;
      if (fallosSeguidos == 1 || fallosSeguidos % 20 == 0) {
        if (codigo == 401 || codigo == 403) Serial.printf("AWS: clave rechazada (HTTP %d). Revisa AWS_CLAVE.\n", codigo);
        else if (codigo > 0) Serial.printf("AWS: respuesta HTTP %d.\n", codigo);
        else Serial.printf("AWS: sin conexión con el servidor (%s). ¿Tiene datos el hotspot?\n",
                           http.errorToString(codigo).c_str());
      }
      cliente.stop();                               // empezar de cero la próxima vez
      vTaskDelay(pdMS_TO_TICKS(fallosSeguidos > 5 ? 3000 : 500));
    }
  }
}

void iniciarEnvio() {
  colaEnvio = xQueueCreate(1, sizeof(EstadoJSON));
  if (!colaEnvio) {
    Serial.println("Sin memoria para la cola de envío.");
    return;
  }
  xTaskCreatePinnedToCore(tareaEnvio, "envioAWS", 10240, nullptr, 1, nullptr, 0);
  Serial.printf("Enviando el estado a AWS cada %lu ms: %s\n", INTERVALO_ENVIO_MS, AWS_URL);
}

// ======================= Arduino =======================
void setup() {
  Serial.begin(115200);

  colaCSI = xQueueCreate(128, sizeof(float));
  if (!colaCSI) {
    Serial.println("Sin memoria para la cola CSI.");
    while (true) delay(1000);
  }

  conectarWiFi();
  // El envío arranca antes de calibrar: así el ruido medido ya incluye el tráfico hacia AWS.
  iniciarEnvio();
  Serial.println("Iniciando calibracion... Por favor, despeja el area entre las placas.");
  configurarCSI();
  iniciarPing();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    vigilarConexion();
    delay(10);
    return;
  }
  if (avisoDesconexion) {
    avisoDesconexion = false;
    WiFi.setSleep(false);
    Serial.println("Reconectado al hotspot.");
    guardarDatosEmisor();
    iniciarPing();
  }

  float amplitud;
  while (xQueueReceive(colaCSI, &amplitud, 0) == pdTRUE) {
    procesarMuestra(amplitud);
    muestrasRecibidas++;
  }

  // Lecturas por segundo, medidas en vivo para el dashboard
  unsigned long transcurrido = millis() - inicioConteoTasa;
  if (transcurrido >= 1000) {
    tasaActual = muestrasRecibidas * 1000.0f / transcurrido;
    muestrasRecibidas = 0;
    inicioConteoTasa = millis();
  }

  if (colaEnvio && millis() - ultimoEnvio >= INTERVALO_ENVIO_MS) {
    ultimoEnvio = millis();
    prepararEnvio();
  }

  // Reporte continuo, haya o no cambios
  if ((estado == LIBRE || estado == OCUPADO) && millis() - ultimoReporte >= INTERVALO_REPORTE_MS) {
    ultimoReporte = millis();
    mostrarEstado(nullptr);
  }

  delay(1); // ceder CPU
}
