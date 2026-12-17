import { test, expect } from '@playwright/test';
import { ExcelReader } from '../../src/helpers/ExcelReader';
import { URLS, PAYMENT } from '../../src/config/environment';
import { AvailabilityPage } from '../../src/pages/nbf/AvailabilityPage';
import { TripSummaryPage } from '../../src/pages/nbf/TripSummaryPage';
import { TravelersPage } from '../../src/pages/nbf/TravelersPage';
import { AncillariesPage } from '../../src/pages/nbf/AncillariesPage';
import { PaymentPage } from '../../src/pages/nbf/PaymentPage';
import { ConfirmationPage } from '../../src/pages/nbf/ConfirmationPage';
import type { NbfCaseData } from '../../src/types';
import type { Page } from '@playwright/test';

// Flujo completo NBF validado en vivo (2026-07-22):
// Step 1: /av/booking/avail                  -> Vuelo + Bundle
// Step 2: /av/booking/travelers              -> Pasajero + Booking holder
// Step 3: /av/booking/travelers?orderId=XXX  -> Ancillaries (genera PNR)
// Step 4: sdkqa.avtest.ink/pay?sessionID=... -> Pago con tarjeta de credito
// Step 5: sdkqa.avtest.ink/confirmation      -> Confirmacion de pago
//
// Para ejecutar solo un caso especifico usar la variable TC_FILTER:
//   $env:TC_FILTER="NBFOW-03"; npx playwright test tests/nbf/nbf.spec.ts
// Para limpiarla:
//   $env:TC_FILTER=""; npx playwright test tests/nbf/nbf.spec.ts

const reader = new ExcelReader('maestro.xlsx');

/** Si TC_FILTER esta definido, solo corre el caso con ese ID (ej: "NBFOW-03") */
const TC_FILTER = process.env['TC_FILTER']?.trim() ?? '';

// ─── Helpers para buildNbfUrl ────────────────────────────────────────────────

/** Abreviaciones de mes en ingles para el formato de fecha NBF (DDMMM) */
const NBF_MONTH_ABBR = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/**
 * Convierte una fecha ISO del Excel ("2026-10-01T00:00:00.000Z")
 * al formato DDMMM requerido por la URL NBF ("01OCT").
 */
function toNbfDate(isoDate: string): string | null {
  const raw = String(isoDate).split('T')[0]; // "2026-10-01"
  const parts = raw.split('-');
  if (parts.length < 3) return null;
  const [, month, day] = parts;
  const abbr = NBF_MONTH_ABBR[parseInt(month, 10) - 1];
  if (!abbr) return null;
  return `${parseInt(day, 10).toString().padStart(2, '0')}${abbr}`; // "01OCT"
}

/** Mapeo del POS del Excel al codigo de pais para el parametro Pais de la URL */
const POS_TO_COUNTRY: Record<string, string> = {
  COP: 'CO', CO: 'CO',
  US: 'US',
  BR: 'BR',
  ES: 'ES',
  UK: 'UK', GB: 'UK',
  AR: 'AR',
  MX: 'MX',
};

/**
 * Construye la URL de navegacion NBF reemplazando TODOS los parametros
 * dinamicos desde el caso de prueba del Excel.
 *
 * La URL base del .env contiene valores fijos (fecha, pasajeros, pais, cabina).
 * Esta funcion los sobrescribe con los datos reales por caso para que cada
 * ejecucion refleje exactamente lo que el Excel define.
 *
 * Parametros reemplazados:
 *   cco → aeropuerto de origen (IATA)
 *   ccd → aeropuerto de destino (IATA)
 *   fi  → fecha de salida (DDMMM)
 *   fr  → fecha de regreso (DDMMM) — solo RT; se elimina para OW
 *   na  → adultos
 *   nj  → youngs
 *   nn  → children
 *   ni  → infants
 *   Pais         → pais del POS
 * La cabina se selecciona en la UI; selectedCabin no se modifica.
 */
function buildNbfUrl(baseUrl: string, tc: NbfCaseData): string {
  const origin = String(tc.Origen ?? '').trim().toUpperCase();
  const destination = String(tc.Destino ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(origin) || !/^[A-Z]{3}$/.test(destination)) {
    throw new Error(`[${tc.TC}] Origen y Destino deben contener codigos IATA de tres letras en el Excel.`);
  }
  if (origin === destination) {
    throw new Error(`[${tc.TC}] Origen y Destino deben ser diferentes (${origin}).`);
  }

  try {
    const url = new URL(baseUrl);
    url.searchParams.set('cco', origin);
    url.searchParams.set('ccd', destination);

    // ── Fecha de salida ────────────────────────────────────────────────────
    const salidaNbf = toNbfDate(String(tc.salida));
    if (salidaNbf) url.searchParams.set('fi', salidaNbf);

    // ── Fecha de regreso (solo Round Trip) ─────────────────────────────────
    const regresoRaw = String(tc.regreso ?? '');
    const regresoNbf = toNbfDate(regresoRaw);
    if (regresoNbf) {
      url.searchParams.set('fr', regresoNbf);
    } else {
      url.searchParams.delete('fr'); // One Way: eliminar si existia en el template
    }

    // ── Pasajeros ──────────────────────────────────────────────────────────
    url.searchParams.set('na', String(Math.max(1, Number(tc.Adultos) || 1)));
    url.searchParams.set('nj', String(Number(tc.Youngs) || 0));
    url.searchParams.set('nn', String(Number(tc.Children) || 0));
    url.searchParams.set('ni', String(Number(tc.Infants) || 0));

    // ── Pais (del POS) ─────────────────────────────────────────────────────
    const country = POS_TO_COUNTRY[String(tc.POS).toUpperCase()] ?? String(tc.POS);
    url.searchParams.set('Pais', country);

    // Nota: selectedCabin NO se modifica aqui.
    // La cabina (Economy / Business) se selecciona en la UI despues de
    // hacer clic en el vuelo, mediante AvailabilityPage.selectBundle().

    return url.toString();
  } catch {
    throw new Error(`[${tc.TC}] No se pudo construir la URL NBF. Revisa la URL base y los datos del Excel.`);
  }
}

/**
 * Ejecuta un caso NBF completo end-to-end.
 */
async function runNbfCase(page: Page, tc: NbfCaseData, url: string): Promise<void> {
  const availPage = new AvailabilityPage(page);
  const tripSummary = new TripSummaryPage(page);
  const travelersPage = new TravelersPage(page);
  const ancillariesPage = new AncillariesPage(page);
  const paymentPage = new PaymentPage(page);
  const confirmationPage = new ConfirmationPage(page);

  const isRoundTrip = String(tc.Viaje).trim().toUpperCase() === 'RT';

  // 1/N: Seleccion de vuelo y bundle -----------------------------------------
  // La URL se construye dinamicamente con los pasajeros del caso (na/nj/nn/ni)
  const nbfUrl = buildNbfUrl(url, tc);
  await test.step(`1 -- Vuelo + Bundle | ${tc.Origen} -> ${tc.Destino}`, async () => {
    await page.goto(nbfUrl);
    await availPage.selectFirstFlight(String(tc.Bundle));
    await availPage.selectBundle(String(tc.Bundle), isRoundTrip);
    await tripSummary.waitForPage();
    await tripSummary.continue();
  });

  // 2/N: Datos de todos los pasajeros + Booking holder -----------------------
  // fillAllPassengers gestiona dinamicamente Adult 1 (Excel) + Adult 2+,
  // Youngs, Children e Infants (datos genericos con edad correcta).
  const passengerLastname = await test.step('2 -- Pasajero(s) + Booking holder', async () => {
    const lastName = await travelersPage.fillAllPassengers(tc);
    await travelersPage.fillBookingHolder(
      String(tc.Telefono),
      String(tc.Correo),
    );
    return lastName;
  });

  // 3/N: Generacion de PNR y ancillaries ------------------------------------
  await test.step('3 -- Ancillaries (genera PNR)', async () => {
    await travelersPage.continue();
    await ancillariesPage.waitForPage();
    await ancillariesPage.handleAncillaries({
      Asiento: String(tc.Asiento),
      'Equipaje Adic': String(tc['Equipaje Adic']),
      'Sala VIP': String(tc['Sala VIP']),
      'Equipaje Deportivo': String(tc['Equipaje Deportivo']),
      'Asistencia Viaje': String(tc['Asistencia Viaje']),
      'Abordaje Prioritario': String(tc['Abordaje Prioritario']),
    }, isRoundTrip);
  });

  // 4/N: Formulario de pago con tarjeta ------------------------------------
  await test.step('4 -- Formulario de pago', async () => {
    await ancillariesPage.goToPayment();
    await paymentPage.waitForPage();
    await paymentPage.fillPaymentForm(PAYMENT);
  });

  // 5/N: Confirmar pago y verificar éxito ------------------------------------
  await test.step('5 -- Confirmacion de pago', async () => {
    await paymentPage.submitPayment();
    const pnr = await confirmationPage.assertPaymentSuccess();

    console.log(`[${tc.TC}] PNR: ${pnr} | Apellido: ${passengerLastname}`);

    // Registrar PNR y apellido en las anotaciones del reporte
    test.info().annotations.push({ type: 'Booking Code (PNR)', description: pnr });
    test.info().annotations.push({ type: 'Apellido', description: passengerLastname });
  });
}

function validateNbfCase(tc: NbfCaseData): void {
  const tcId = String(tc.TC ?? '').trim();
  const requiredFields: Array<[string, unknown]> = [
    ['TC', tc.TC],
    ['POS', tc.POS],
    ['Origen', tc.Origen],
    ['Destino', tc.Destino],
    ['salida', tc.salida],
    ['Viaje', tc.Viaje],
    ['Bundle', tc.Bundle],
    ['Adultos', tc.Adultos],
  ];

  for (const [field, value] of requiredFields) {
    if (value === null || value === undefined || String(value).trim() === '') {
      throw new Error(`[${tcId || 'SIN TC'}] Falta el dato obligatorio "${field}" en el Excel.`);
    }
  }

  const travel = String(tc.Viaje).trim().toUpperCase();
  if (!['OW', 'RT'].includes(travel)) {
    throw new Error(`[${tcId}] El campo "Viaje" debe ser OW o RT.`);
  }
  if (travel === 'RT' && (!tc.regreso || String(tc.regreso).trim() === '')) {
    throw new Error(`[${tcId}] Falta la fecha "regreso" para un caso Round Trip.`);
  }

  const bundle = String(tc.Bundle).trim();
  if (!/^(Eco|Bus)\s+(Basic|Classic|Flex)$/i.test(bundle)) {
    throw new Error(`[${tcId}] El campo "Bundle" debe tener el formato "Eco Basic", "Eco Classic", "Eco Flex", "Bus Basic", "Bus Classic" o "Bus Flex".`);
  }

  const passengerFields = ['Adultos', 'Youngs', 'Children', 'Infants'] as const;
  for (const field of passengerFields) {
    const rawValue = tc[field];
    const numericValue = Number(rawValue);
    if (!Number.isInteger(numericValue) || numericValue < 0) {
      throw new Error(`[${tcId}] El campo "${field}" debe ser un entero mayor o igual a cero.`);
    }
  }
  if (Number(tc.Adultos) < 1) {
    throw new Error(`[${tcId}] El caso debe incluir al menos un adulto.`);
  }
}

// ────────────────────────────────────────────────────────────────
// NBF -- One Way
// ────────────────────────────────────────────────────────────────
test.describe('NBF -- One Way (DDT)', () => {
  let testData: NbfCaseData[] = [];

  test.beforeAll(async () => {
    testData = await reader.getSheetData<NbfCaseData>('NBF_OW');
    console.log(`NBF_OW: ${testData.length} casos cargados`);
  });

  test('Ejecutar casos One Way desde Excel', async ({ browser }) => {
    const failures: string[] = [];

    if (TC_FILTER && /^NBFRT/i.test(TC_FILTER)) return;
    const matchingCases = TC_FILTER
      ? testData.filter(tc => String(tc.TC) === TC_FILTER)
      : testData;
    if (TC_FILTER && matchingCases.length === 0) {
      throw new Error(`TC_FILTER="${TC_FILTER}" no coincide con ningún caso One Way.`);
    }

    for (const tc of matchingCases) {
      const context = await browser.newContext({
        permissions: ['clipboard-read', 'clipboard-write'],
        viewport: null,
      });
      const page = await context.newPage();

      await test.step(`[${tc.TC}] ${tc.Cobertura} | POS:${tc.POS} | Bundle:${tc.Bundle}`, async () => {
        try {
          validateNbfCase(tc);
          await runNbfCase(page, tc, URLS.NBF_OW);
        } catch (err) {
          // Registrar el fallo sin detener el resto de las filas
          const msg = `[${tc.TC}] FALLO: ${(err as Error).message}`;
          failures.push(msg);
          console.error(msg);
          // Navegar a URL base para limpiar el estado del browser antes del siguiente caso
          await page.goto('about:blank').catch(() => { });
        }
      });
      await context.close();
    }

    // Fallar el test al final si alguna fila tuvo error
    if (failures.length > 0) {
      throw new Error(`${failures.length} caso(s) fallaron:\n${failures.join('\n')}`);
    }
  });
});

// ────────────────────────────────────────────────────────────────
// NBF -- Round Trip
// ────────────────────────────────────────────────────────────────
test.describe('NBF -- Round Trip (DDT)', () => {
  let testData: NbfCaseData[] = [];

  test.beforeAll(async () => {
    testData = await reader.getSheetData<NbfCaseData>('NBF_RT');
    console.log(`NBF_RT: ${testData.length} casos cargados`);
  });

  test('Ejecutar casos Round Trip desde Excel', async ({ browser }) => {
    const failures: string[] = [];

    if (TC_FILTER && /^NBFOW/i.test(TC_FILTER)) return;
    const matchingCases = TC_FILTER
      ? testData.filter(tc => String(tc.TC) === TC_FILTER)
      : testData;
    if (TC_FILTER && matchingCases.length === 0) {
      throw new Error(`TC_FILTER="${TC_FILTER}" no coincide con ningún caso Round Trip.`);
    }

    for (const tc of matchingCases) {
      const context = await browser.newContext({
        permissions: ['clipboard-read', 'clipboard-write'],
        viewport: null,
      });
      const page = await context.newPage();

      await test.step(`[${tc.TC}] ${tc.Cobertura} | POS:${tc.POS} | Bundle:${tc.Bundle}`, async () => {
        try {
          validateNbfCase(tc);
          await runNbfCase(page, tc, URLS.NBF_RT);
        } catch (err) {
          const msg = `[${tc.TC}] FALLO: ${(err as Error).message}`;
          failures.push(msg);
          console.error(msg);
          await page.goto('about:blank').catch(() => { });
        }
      });
      await context.close();
    }

    if (failures.length > 0) {
      throw new Error(`${failures.length} caso(s) fallaron:\n${failures.join('\n')}`);
    }
  });
});