import type { DatabaseDriver, DriverId } from './interfaces';

export class DriverRegistry {
  private readonly drivers = new Map<DriverId, DatabaseDriver>();

  constructor(drivers: readonly DatabaseDriver[] = []) {
    for (const driver of drivers) {
      this.register(driver);
    }
  }

  register(driver: DatabaseDriver): void {
    if (this.drivers.has(driver.id)) {
      throw new Error(`Driver ${driver.id} is already registered.`);
    }

    this.drivers.set(driver.id, driver);
  }

  get(driverId: DriverId): DatabaseDriver | undefined {
    return this.drivers.get(driverId);
  }

  require(driverId: DriverId): DatabaseDriver {
    const driver = this.get(driverId);
    if (!driver) {
      throw new Error(`Driver ${driverId} is not registered.`);
    }

    return driver;
  }

  has(driverId: DriverId): boolean {
    return this.drivers.has(driverId);
  }

  list(): readonly DatabaseDriver[] {
    return [...this.drivers.values()];
  }
}
