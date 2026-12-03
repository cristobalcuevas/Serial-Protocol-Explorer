# Terminal Explorer

Aplicación web para diagnosticar dispositivos serie UART/RS-232/RS-485 desde el navegador. Incluye un terminal de transmisión y recepción, generador de tramas HEX/ASCII y una herramienta experimental para probar configuraciones UART y descubrir respuestas compatibles con varios protocolos, incluido Modbus.

La comunicación se realiza directamente desde el navegador mediante **Web Serial API**. No hay un servidor intermedio. Para usar el puerto serie se necesita un navegador compatible (por ejemplo, Chrome o Edge), conceder acceso al dispositivo y conectar un adaptador serie adecuado.

## Requisitos

- Node.js `>=22.23.4`
- npm
- Navegador con soporte para Web Serial

## Desarrollo

```sh
npm install
npm run dev
```

## Comandos

- `npm run dev`: inicia el servidor de desarrollo.
- `npm run build`: genera la versión de producción en `dist/`.
- `npm run preview`: sirve localmente la compilación.

## Tecnologías

Astro, TypeScript, Tailwind CSS y Web Serial API. La configuración produce una salida estática y está preparada para despliegue en Vercel.

## Precaución

El descubrimiento envía consultas activas y tiene carácter experimental. Úsalo únicamente con dispositivos aislados de instalaciones operativas: las consultas podrían provocar respuestas o acciones no previstas. La aplicación observa bytes serie; no mide directamente las señales eléctricas RS-232/RS-485.
