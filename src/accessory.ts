import { PlatformAccessory, CharacteristicValue, Service, Characteristic } from 'homebridge';
import { SensusAnalyticsPlatform } from './platform';
import { SensusAnalyticsApi, SensusData, HourlyEntry } from './sensusApi';

// Eve for HomeKit custom characteristic UUIDs for water meters
const EVE_UUID_WATER_CONSUMPTION = 'E863F10D-079E-48FF-8F27-9C2605A29F52'; // daily usage
const EVE_UUID_TOTAL_WATER = 'E863F10C-079E-48FF-8F27-9C2605A29F52';       // billing-period total

const DEFAULT_POLL_INTERVAL_MINUTES = 30;

// Eve history entries store power as an unsigned 16-bit value in tenths of a watt.
const EVE_MAX_HISTORY_POWER = 6553.5;
// Eve energy history is sampled every 10 minutes; each hour becomes 6 samples.
const HISTORY_SAMPLE_SECONDS = 600;
const HISTORY_SAMPLES_PER_HOUR = 6;

export class SensusWaterMeterAccessory {
  private readonly leakService: Service;
  private readonly leakThreshold: number;
  private readonly pollIntervalMs: number;
  private readonly displayUnit: string;
  private readonly sensusDisplayMultiplier: number;

  // Direct references to Eve custom characteristics to avoid UUID lookups on update
  private readonly eveConsumptionChar: Characteristic;
  private readonly eveTotalChar: Characteristic;

  // fakegato-history service that feeds Eve's consumption graph
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly historyService: any;

  private lastData: SensusData | null = null;

  constructor(
    private readonly platform: SensusAnalyticsPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly apiClient: SensusAnalyticsApi,
  ) {
    const { hap } = platform.api;
    const { Service: Svc, Characteristic: Char } = platform;

    this.leakThreshold = (platform.config.leakThreshold as number | undefined) ?? 150;
    this.pollIntervalMs =
      ((platform.config.pollInterval as number | undefined) ?? DEFAULT_POLL_INTERVAL_MINUTES) *
      60 *
      1000;
    this.displayUnit = (platform.config.displayUnit as string | undefined) ?? 'gal';
    this.sensusDisplayMultiplier = this.getPositiveNumberConfig(
      platform.config.sensusDisplayMultiplier,
      1,
    );

    // ── Accessory Information ─────────────────────────────────────────────
    this.accessory
      .getService(Svc.AccessoryInformation)!
      .setCharacteristic(Char.Manufacturer, 'Sensus')
      .setCharacteristic(Char.Model, 'Smart Water Meter')
      .setCharacteristic(
        Char.SerialNumber,
        (accessory.context.meterNumber as string | undefined) ?? 'Unknown',
      );

    // ── Leak Sensor (primary HomeKit service) ─────────────────────────────
    // Visible in Apple Home app as a leak sensor tile with alert notifications
    this.leakService =
      this.accessory.getService(Svc.LeakSensor) ?? this.accessory.addService(Svc.LeakSensor);

    this.leakService.setCharacteristic(Char.Name, accessory.displayName);

    this.leakService
      .getCharacteristic(Char.LeakDetected)
      .onGet(this.handleLeakDetectedGet.bind(this));

    this.leakService
      .getCharacteristic(Char.StatusActive)
      .onGet(() => true);

    // ── Eve Custom Characteristics ────────────────────────────────────────
    // These are shown in the Eve for HomeKit app as consumption graphs.
    // They are attached to the LeakSensor service so they share one accessory tile.

    this.eveConsumptionChar = this.addEveCharacteristic(
      'Water Consumption',
      EVE_UUID_WATER_CONSUMPTION,
      hap.Formats.FLOAT,
      [hap.Perms.NOTIFY, hap.Perms.PAIRED_READ],
      0, 1_000_000, 0.001,
    );

    this.eveTotalChar = this.addEveCharacteristic(
      'Total Water Consumption',
      EVE_UUID_TOTAL_WATER,
      hap.Formats.FLOAT,
      [hap.Perms.NOTIFY, hap.Perms.PAIRED_READ],
      0, 1_000_000_000, 0.001,
    );

    // ── Eve History (fakegato) ────────────────────────────────────────────
    // Sensus delivers hourly usage a day late, so the built-in 10-minute timer is
    // disabled: we write each finished hour ourselves, back-dated to when it happened.
    // Vendored copy without the Google Drive backend (see vendor/fakegato-history/README.md).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const FakeGatoHistoryService = require('../vendor/fakegato-history/fakegato-history.js')(platform.api);
    this.historyService = new FakeGatoHistoryService('energy', this.accessory, {
      log: platform.log,
      storage: 'fs',
      disableTimer: true,
      disableRepeatLastData: true,
    });

    // fakegato saves the whole history file after every entry, and its writer retries
    // queued writes in no particular order. Logging a day of hours at once can then leave
    // an older snapshot on disk. Collapse those saves into one write of the latest state.
    const saveNow = this.historyService.save.bind(this.historyService);
    let saveTimer: NodeJS.Timeout | undefined;
    this.historyService.save = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNow, 2000);
    };

    // ── Start polling ─────────────────────────────────────────────────────
    this.poll();
    setInterval(() => this.poll(), this.pollIntervalMs);
  }

  /**
   * Helper to get the conversion factor from the Sensus API unit to Gallons.
   */
  private getSensusUnitMultiplier(sensusUnit: string): number {
    const unit = sensusUnit.toUpperCase().trim();
    if (unit === 'CCF' || unit === 'HCF') {
      return 748.052; // 1 CCF = 748.052 Gallons
    }
    if (unit === 'CF' || unit === 'CUBIC_FOOT' || unit === 'CUBIC_FEET' || unit === 'CUBIC FEET') {
      return 7.48052; // 1 Cubic Foot = 7.48052 Gallons
    }
    if (unit === 'L' || unit === 'LITER' || unit === 'LITERS' || unit === 'LITRES') {
      return 0.264172; // 1 Liter = 0.264172 Gallons
    }
    return 1.0; // Default to 1 (already gallons or unknown)
  }

  private getPositiveNumberConfig(value: unknown, fallback: number): number {
    const parsedValue = typeof value === 'string' ? Number(value) : value;
    return typeof parsedValue === 'number' && Number.isFinite(parsedValue) && parsedValue > 0
      ? parsedValue
      : fallback;
  }

  private convertSensusValueToGallons(value: number, sensusUnit: string): number {
    return value * this.getSensusUnitMultiplier(sensusUnit) * this.sensusDisplayMultiplier;
  }

  /**
   * Converts a value in Gallons to the user's configured HomeKit display unit (gal or l).
   */
  private convertGallonsToDisplayUnit(gallons: number): number {
    if (this.displayUnit === 'l') {
      return gallons * 3.78541; // 1 Gallon = 3.78541 Liters
    }
    return gallons; // Default to Gallons
  }

  /**
   * Creates and registers a custom Characteristic on the LeakSensor service.
   * If the characteristic already exists (restored from cache), it is returned as-is.
   */
  private addEveCharacteristic(
    displayName: string,
    uuid: string,
    format: string,
    perms: string[],
    minValue: number,
    maxValue: number,
    minStep: number,
  ): Characteristic {
    const { hap } = this.platform.api;

    const existing = this.leakService.characteristics.find((c) => c.UUID === uuid);
    if (existing) {
      return existing;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const props: any = { format, unit: this.displayUnit, minValue, maxValue, minStep, perms };
    const char = new hap.Characteristic(displayName, uuid, props);
    char.setValue(0);
    this.leakService.addCharacteristic(char);
    return char;
  }

  /** Time (seconds) of the newest entry in fakegato's history, or 0 if it is empty. */
  private newestHistoryEntrySec(): number {
    const h = this.historyService;
    if (!h.usedMemory || !Array.isArray(h.history) || !h.memorySize) {
      return 0;
    }
    const entry = h.history[h.lastEntry % h.memorySize];
    return typeof entry?.time === 'number' ? entry.time : 0;
  }

  /** Resolves true once fakegato has loaded its persisted history from disk. */
  private async waitForHistoryLoaded(timeoutMs = 10_000): Promise<boolean> {
    const start = Date.now();
    while (!this.historyService.isHistoryLoaded()) {
      if (Date.now() - start > timeoutMs) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return true;
  }

  /**
   * Writes finished hours that haven't been logged yet to Eve's history.
   *
   * Eve's energy graph integrates power over time, so an hour of N gallons is written as
   * six 10-minute samples of N watts: Eve then shows that hour as N Wh. In other words,
   * 1 Wh in Eve = 1 gallon (or liter, per displayUnit), and 1 kWh = 1,000 gallons.
   */
  private async logHourlyHistory(hourly: HourlyEntry[]): Promise<void> {
    if (!(await this.waitForHistoryLoaded())) {
      this.platform.log.debug('Sensus Analytics: history not loaded yet, will retry next poll');
      return;
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const extra: any = this.historyService.getExtraPersistedData() ?? {};
    // Eve reads history in order, so never write an hour that starts before the newest
    // existing entry (e.g. a history file left behind by an older version of the plugin).
    const newestEntrySec = this.newestHistoryEntrySec();
    const lastLoggedSec = Math.max(
      typeof extra.lastHourStart === 'number' ? extra.lastHourStart : 0,
      newestEntrySec - 1,
    );
    const nowSec = Date.now() / 1000;

    const pending = hourly
      .map((h) => ({
        ...h,
        // Sensus timestamps are milliseconds; accept seconds too, just in case.
        startSec: Math.floor(h.timestamp > 1e12 ? h.timestamp / 1000 : h.timestamp),
      }))
      .filter((h) => Number.isFinite(h.startSec) && h.startSec > lastLoggedSec)
      // Only log complete hours, so a partially reported hour is never frozen in history.
      .filter((h) => h.startSec + 3600 <= nowSec)
      .sort((a, b) => a.startSec - b.startSec);

    if (pending.length === 0) {
      return;
    }

    let newest = lastLoggedSec;
    for (const hour of pending) {
      const gallons = this.convertSensusValueToGallons(hour.usage || 0, hour.usageUnit);
      const amount = this.convertGallonsToDisplayUnit(gallons);
      const power = Math.min(Math.max(amount, 0), EVE_MAX_HISTORY_POWER);
      if (amount > EVE_MAX_HISTORY_POWER) {
        this.platform.log.warn(
          `Sensus Analytics: hour at ${new Date(hour.startSec * 1000).toISOString()} used ` +
          `${amount.toFixed(1)} ${this.displayUnit}, capped at ${EVE_MAX_HISTORY_POWER} in Eve history`,
        );
      }
      for (let i = 1; i <= HISTORY_SAMPLES_PER_HOUR; i++) {
        this.historyService.addEntry({ time: hour.startSec + i * HISTORY_SAMPLE_SECONDS, power });
      }
      newest = hour.startSec;
    }

    this.historyService.setExtraPersistedData({ ...extra, lastHourStart: newest });
    this.historyService.save();
    this.platform.log.debug(`Sensus Analytics: logged ${pending.length} hour(s) to Eve history`);
  }

  /** Called by HomeKit to read the current leak state. */
  private handleLeakDetectedGet(): CharacteristicValue {
    const { LEAK_DETECTED, LEAK_NOT_DETECTED } = this.platform.Characteristic.LeakDetected;

    if (!this.lastData) {
      return LEAK_NOT_DETECTED;
    }

    const dailyUsageGallons = this.convertSensusValueToGallons(
      this.lastData.daily.dailyUsage,
      this.lastData.daily.usageUnit,
    );

    return dailyUsageGallons > this.leakThreshold
      ? LEAK_DETECTED
      : LEAK_NOT_DETECTED;
  }

  /** Fetch latest data from Sensus Analytics and push updates to HomeKit. */
  private async poll(): Promise<void> {
    this.platform.log.debug('Sensus Analytics: polling for new data...');

    const data = await this.apiClient.fetchData();
    if (!data) {
      this.platform.log.warn('Sensus Analytics: no data returned, will retry next interval');
      return;
    }

    this.lastData = data;
    const { daily, hourly } = data;
    const { LEAK_DETECTED, LEAK_NOT_DETECTED } = this.platform.Characteristic.LeakDetected;

    // Convert raw API values (which can be in CCF, CF, liters, etc.) to Gallons
    const unitMultiplier = this.getSensusUnitMultiplier(daily.usageUnit);
    const totalMultiplier = unitMultiplier * this.sensusDisplayMultiplier;
    const dailyUsageGallons = daily.dailyUsage * totalMultiplier;
    const odometerGallons = daily.odometer * totalMultiplier;
    const billingUsageGallons = daily.billingUsage * totalMultiplier;

    // Perform leak check in Gallons
    const isLeaking = dailyUsageGallons > this.leakThreshold;

    // Push leak status to HomeKit
    this.leakService.updateCharacteristic(
      this.platform.Characteristic.LeakDetected,
      isLeaking ? LEAK_DETECTED : LEAK_NOT_DETECTED,
    );

    // Convert from Gallons to configured display unit (gal or l)
    const dailyUsageDisplay = this.convertGallonsToDisplayUnit(dailyUsageGallons);
    const odometerDisplay = this.convertGallonsToDisplayUnit(odometerGallons);
    const billingDisplay = this.convertGallonsToDisplayUnit(billingUsageGallons);

    // Update custom Eve characteristics
    // - eveConsumptionChar (E863F10D, Current Power / Consumption in Watts) displays daily value
    this.eveConsumptionChar.updateValue(dailyUsageDisplay);
    // - eveTotalChar (E863F10C, Total Consumption) shows the value as-is, labeled kWh.
    //   Use the current billing-period total rather than the lifetime odometer: the
    //   odometer is tens of millions of gallons, which overflowed the characteristic's
    //   max and made Eve's derived "Total Cost" meaningless. With the billing total,
    //   setting Eve's energy price to your water price per gallon gives a bill estimate.
    this.eveTotalChar.updateValue(billingDisplay);

    // Add newly available hourly usage to Eve's history graph
    this.logHourlyHistory(hourly).catch((err) =>
      this.platform.log.warn('Sensus Analytics: failed to update Eve history:', (err as Error).message),
    );

    // Log a summary showing both raw units and HomeKit display units
    const lastHour = hourly.at(-1);
    this.platform.log.info(
      `[${this.accessory.displayName}] ` +
      `daily=${dailyUsageDisplay.toFixed(2)} ${this.displayUnit} (raw=${daily.dailyUsage} ${daily.usageUnit}) | ` +
      `odometer=${odometerDisplay.toFixed(2)} ${this.displayUnit} (raw=${daily.odometer} ${daily.usageUnit}) | ` +
      `billing=${billingUsageGallons.toFixed(2)} gal (raw=${daily.billingUsage} ${daily.usageUnit}) | ` +
      `conversionMultiplier=${totalMultiplier} | ` +
      `leak=${isLeaking}` +
      (lastHour ? ` | lastHourUsage=${lastHour.usage} | temp=${lastHour.temp}°F` : ''),
    );
  }
}
