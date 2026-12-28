import { Injectable, inject } from '@angular/core';
import { Firestore, doc, getDoc, setDoc } from '@angular/fire/firestore';
import { APPOINTMENT_TYPES, AppointmentType } from '../models/appointment.model';
import {
  APPOINTMENT_PRICE_PACKAGES,
  AppointmentPricePackageId,
} from '../models/appointment-pricing.model';

export type AppointmentPrices = Partial<
  Record<AppointmentType, Partial<Record<AppointmentPricePackageId, number>>>
>;

@Injectable({ providedIn: 'root' })
export class AppointmentPricingService {
  private readonly firestore = inject(Firestore);
  private readonly settingsRef = doc(this.firestore, 'appointmentPrices/byType');

  async getPrices(): Promise<AppointmentPrices> {
    const snapshot = await getDoc(this.settingsRef);
    if (!snapshot.exists()) return {};

    const rawPrices = snapshot.data()['pricesInCents'];
    if (typeof rawPrices !== 'object' || rawPrices === null || Array.isArray(rawPrices)) {
      throw new Error('Formato de preços de agendamento inválido.');
    }

    const storedPrices = rawPrices as Record<string, unknown>;
    const prices: AppointmentPrices = {};
    for (const type of APPOINTMENT_TYPES) {
      const typePrices = storedPrices[type];
      if (typePrices === undefined) continue;
      if (typeof typePrices === 'number') {
        if (!Number.isSafeInteger(typePrices) || typePrices < 0) {
          throw new Error(`Preço inválido para o tipo "${type}".`);
        }
        prices[type] = { eclipse: typePrices };
        continue;
      }
      if (typeof typePrices !== 'object' || typePrices === null || Array.isArray(typePrices)) {
        throw new Error(`Formato de preços inválido para o tipo "${type}".`);
      }

      const storedTypePrices = typePrices as Record<string, unknown>;
      const packagePrices: Partial<Record<AppointmentPricePackageId, number>> = {};
      for (const pricePackage of APPOINTMENT_PRICE_PACKAGES) {
        const cents = storedTypePrices[pricePackage.id];
        if (cents === undefined) continue;
        if (typeof cents !== 'number' || !Number.isSafeInteger(cents) || cents < 0) {
          throw new Error(`Preço inválido para "${pricePackage.name}" (${type}).`);
        }
        packagePrices[pricePackage.id] = cents;
      }
      prices[type] = packagePrices;
    }
    return prices;
  }

  savePrices(pricesInCents: AppointmentPrices): Promise<void> {
    return setDoc(this.settingsRef, {
      pricesInCents,
      updatedAt: new Date().toISOString(),
    });
  }
}
