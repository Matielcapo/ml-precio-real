# ML Precio Real (Compra Internacional)

Extensión open-source (Manifest V3) para **Chrome, Edge y Brave** que calcula en segundo plano el **precio final real exacto** (producto + impuestos de importación + envío) en publicaciones de **Compra Internacional** de Mercado Libre Argentina (`mercadolibre.com.ar`) y reemplaza el precio principal en el lugar, tanto en el catálogo/búsquedas como en las fichas de producto.

![Demo de ML Precio Real](assets/demo.gif)

---

## Qué hace

- **Solo precios exactos de Mercado Libre (sin estimaciones):** Consulta el resumen real del checkout en segundo plano usando tu sesión local y tu código postal. Si Mercado Libre no devuelve el monto exacto (por ejemplo, si no iniciaste sesión), deja el precio original intacto.
- **100% en segundo plano, 0 pestañas abiertas:** Funciona únicamente con `fetch()` desde el Service Worker, liviano incluso en PCs de bajos recursos.
- **Integración nativa con Andes UI:** Reemplaza el precio en el mismo lugar respetando la tipografía de Mercado Libre y agrega un ícono discreto `(i)` verde que, al pasar el mouse o hacer clic, muestra el desglose completo (`Producto` + `Impuestos de importación` + `Envío` + `Total final`).
- **Rápida y con caché local:** Prioriza primero los productos visibles en pantalla, cachea los resultados 30 minutos en RAM/local para que al entrar a la ficha o volver al catálogo sea instantáneo, y soporta cambios de variantes (color/talle).
- **Simple:** Activada por defecto, con un único interruptor ON/OFF en el popup.

---

## Requisito

- Tener **sesión iniciada en Mercado Libre Argentina** (`mercadolibre.com.ar`), ya que Mercado Libre calcula los impuestos exactos en el checkout asociado a tu cuenta y código postal.

---

## Instalación (Chrome / Edge / Brave)

1. Descargá el `.zip` de la última versión desde [**Releases**](https://github.com/Matielcapo/ml-precio-real/releases/latest) (o cloná este repositorio) y descomprimilo en una carpeta fija de tu PC.
2. Abrí en tu navegador:
   - **Chrome:** `chrome://extensions`
   - **Edge:** `edge://extensions`
   - **Brave:** `brave://extensions`
3. Activá **Modo de desarrollador** (*Developer mode*) arriba a la derecha.
4. Hacé clic en **Cargar descomprimida** (*Load unpacked*) y seleccioná la carpeta donde está `manifest.json`.
5. ¡Listo! Entrá a `mercadolibre.com.ar`, buscá cualquier producto de **Compra Internacional** y vas a ver el precio final real con el ícono `(i)` verde.

---

## Privacidad y seguridad

- **Cero servidores externos y cero analíticas:** La extensión solo se comunica con `mercadolibre.com.ar` y `api.mercadolibre.com` directamente desde tu navegador.
- **No altera tus compras del carrito:** Antes de consultar, registra qué productos ya tenías en el carrito y luego retira automáticamente únicamente los ítems consultados mediante una limpieza controlada que nunca toca tus compras preexistentes ni tus variantes.
- **100% auditable:** Código JavaScript plano sin bundlers ni ofuscación.

---

## Estructura del proyecto

```text
ml-precio-real/
├── manifest.json        # Configuración Manifest V3 y permisos mínimos
├── icons/               # Íconos de la extensión (16, 48, 128 px)
├── src/
│   ├── pageBridge.js    # Lector en mundo MAIN del estado embebido de la página
│   ├── content.js       # Detección internacional, reemplazo in-place, tooltip y observer
│   ├── styles.css       # Estilos nativos Andes UI (spinner, botón (i) verde, tooltip)
│   ├── background.js    # Service Worker: verificación de precios, caché y coordinación de limpieza
│   ├── cartGuard.js     # Snapshot de productos preexistentes y journal persistente de limpieza
│   ├── cartCleaner.js   # Limpieza segura por DOM en /gz/cart* (icon-delete_bin)
│   ├── mlParser.js      # Parser rápido del resumen de checkout y sanitización
│   ├── popup.html       # Popup minimalista (ON/OFF, caché y diagnóstico)
│   ├── popup.css        # Estilos del popup
│   └── popup.js         # Lógica del popup
├── LICENSE
└── README.md
```

---

## Aviso

Proyecto independiente y open-source, **no afiliado ni respaldado por Mercado Libre**. Los montos finales oficiales siempre son los que muestra Mercado Libre al momento de confirmar tu compra.
