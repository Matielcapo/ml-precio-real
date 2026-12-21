# ML Precio Real (Compra Internacional)

Extensión open-source (Manifest V3) para **Chrome, Edge y Brave** que muestra el **precio final exacto** (producto + impuestos de importación + envío) en publicaciones de **Compra Internacional** de Mercado Libre Argentina (`mercadolibre.com.ar`) directamente sobre el precio publicado, sin abrir pestañas y manteniendo intacto tu carrito.

![Demo de ML Precio Real](assets/demo.gif)

---

## Qué hace

- **Precio final exacto en el lugar:** Reemplaza el precio publicado por el monto total real con impuestos de importación y envío incluidos, manteniendo el diseño nativo de Mercado Libre.
- **Desglose al instante:** Agrega un ícono discreto `(i)` verde junto al precio que muestra el desglose completo (**Producto**, **Impuestos de importación**, **Envío** y **Total final**).
- **Automático y rápido:** Funciona en fichas de producto, listados, búsquedas y carruseles procesando únicamente las tarjetas internacionales visibles en pantalla, con caché local de 30 minutos.
- **Protección total del carrito:** 0 pestañas en segundo plano, preservación de productos preexistentes, validación previa de envío a domicilio para tu código postal, corte de seguridad ante límites de red y limpieza automática garantizada.

---

## Privacidad y seguridad

- **Permisos mínimos:** Solo utiliza `storage` y `activeTab` en `mercadolibre.com.ar` y `api.mercadolibre.com`.
- **Sin servidores externos ni telemetría:** Toda la lógica corre localmente en tu navegador usando tu sesión activa de Mercado Libre.
- **100% auditable:** Código JavaScript plano sin bundlers ni ofuscación.

---

## Instalación (Chrome / Edge / Brave)

1. Descargá `ml-precio-real-v1.5.0.zip` desde la última [**Release**](https://github.com/Matielcapo/ml-precio-real/releases/latest) y descomprimilo en una carpeta fija de tu PC.
2. Abrí `chrome://extensions` (o `edge://extensions` / `brave://extensions`).
3. Activá **Modo de desarrollador** (*Developer mode*) arriba a la derecha.
4. Tocá **Cargar descomprimida** (*Load unpacked*) y seleccioná la carpeta donde está `manifest.json`.

---

## Estructura del proyecto

```text
ml-precio-real/
├── manifest.json        # Configuración Manifest V3 y permisos mínimos (storage, activeTab)
├── icons/               # Íconos de la extensión (16, 48, 128 px)
├── assets/              # Demo visual para el README
├── src/
│   ├── pageBridge.js    # Lector en mundo MAIN del estado embebido de la página
│   ├── content.js       # Detección internacional por viewport, reemplazo in-place y tooltip
│   ├── styles.css       # Estilos nativos Andes UI (spinner, botón (i) verde, tooltip y avisos)
│   ├── background.js    # Service Worker v3 (cola paralela, caché local y limpieza segura)
│   ├── mlParser.js      # Utilidades de parseo, validación anti-contaminación y sanitización
│   ├── popup.html       # Popup minimalista (ON/OFF, caché y diagnóstico)
│   ├── popup.css        # Estilos del popup
│   └── popup.js         # Lógica del popup
├── LICENSE
└── README.md
```

---

## Aviso

Proyecto independiente y open-source, **no afiliado ni respaldado por Mercado Libre**. Los montos finales oficiales son siempre los confirmados por Mercado Libre al completar tu compra.
