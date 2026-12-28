import { Component, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, ValidatorFn } from '@angular/forms';
import { FirebaseError } from 'firebase/app';
import { APPOINTMENT_TYPES, AppointmentType } from '../../../core/models/appointment.model';
import {
  APPOINTMENT_CUSTOM_PRODUCTS,
  APPOINTMENT_PAYMENT_OPTIONS,
  APPOINTMENT_PRICE_PACKAGES,
  AppointmentPricePackageId,
} from '../../../core/models/appointment-pricing.model';
import {
  AppointmentPrices,
  AppointmentPricingService,
} from '../../../core/services/appointment-pricing.service';

@Component({
  selector: 'app-admin-appointment-prices',
  standalone: true,
  imports: [ReactiveFormsModule],
  templateUrl: './admin-appointment-prices.component.html',
  styleUrl: './admin-appointment-prices.component.scss',
})
export class AdminAppointmentPricesComponent {
  private readonly fb = inject(FormBuilder);
  private readonly pricing = inject(AppointmentPricingService);
  private readonly priceValidator: ValidatorFn = (control) => {
    const value = String(control.value ?? '').trim();
    if (!value) return null;
    if (!/^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{0,2})?$/.test(value)) {
      return { brlCurrency: true };
    }
    const amount = Number(value.replace(/\./g, '').replace(',', '.'));
    const cents = Math.round(amount * 100);
    return Number.isFinite(amount) && amount >= 0 && Number.isSafeInteger(cents)
      ? null
      : { brlCurrency: true };
  };

  readonly types = APPOINTMENT_TYPES;
  readonly packages = APPOINTMENT_PRICE_PACKAGES;
  readonly paymentOptions = APPOINTMENT_PAYMENT_OPTIONS;
  readonly customProducts = APPOINTMENT_CUSTOM_PRODUCTS;
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly message = signal('');
  readonly error = signal('');
  readonly canRetryLoad = signal(false);

  readonly form = this.fb.group({
    prices: this.fb.array(
      this.types.flatMap(() =>
        this.packages.map(() => this.fb.nonNullable.control('', this.priceValidator))
      )
    ),
  });

  constructor() {
    void this.loadPrices();
  }

  async loadPrices(): Promise<void> {
    this.loading.set(true);
    this.error.set('');
    this.canRetryLoad.set(false);
    try {
      const prices = await this.pricing.getPrices();
      this.types.forEach((type, typeIndex) => {
        this.packages.forEach((pricePackage, packageIndex) => {
          const cents = prices[type]?.[pricePackage.id];
          this.form.controls.prices
            .at(this.priceIndex(typeIndex, packageIndex))
            .setValue(cents === undefined ? '' : this.formatBrl(cents));
        });
      });
    } catch (err) {
      console.error('[AdminAppointmentPrices.loadPrices]', err);
      this.canRetryLoad.set(true);
      this.error.set(
        err instanceof FirebaseError && err.code === 'permission-denied'
          ? 'Sem permissão para consultar os valores. Entre com uma conta administradora.'
          : 'Não foi possível carregar os valores dos ensaios.'
      );
    } finally {
      this.loading.set(false);
    }
  }

  async save(): Promise<void> {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.error.set('Informe valores válidos, iguais ou maiores que zero.');
      return;
    }

    this.saving.set(true);
    this.message.set('');
    this.error.set('');

    const pricesInCents: AppointmentPrices = {};
    let hasInvalidValue = false;
    this.types.forEach((type, typeIndex) => {
      const packagePrices: Partial<Record<AppointmentPricePackageId, number>> = {};
      this.packages.forEach((pricePackage, packageIndex) => {
        const value = this.form.controls.prices.at(this.priceIndex(typeIndex, packageIndex)).value;
        if (!value.trim()) return;
        const cents = this.parseBrlCents(value);
        if (cents === null) {
          hasInvalidValue = true;
          return;
        }
        packagePrices[pricePackage.id] = cents;
      });
      if (Object.keys(packagePrices).length) pricesInCents[type] = packagePrices;
    });

    if (hasInvalidValue) {
      this.error.set('Confira os valores no formato brasileiro, com no máximo duas casas decimais.');
      this.saving.set(false);
      return;
    }

    try {
      await this.pricing.savePrices(pricesInCents);
      this.canRetryLoad.set(false);
      this.message.set('Valores dos ensaios salvos.');
    } catch (err) {
      console.error('[AdminAppointmentPrices.save]', err);
      this.error.set(
        err instanceof FirebaseError && err.code === 'permission-denied'
          ? 'Sem permissão para salvar os valores. Entre com uma conta administradora.'
          : 'Não foi possível salvar os valores dos ensaios.'
      );
    } finally {
      this.saving.set(false);
    }
  }

  priceIndex(typeIndex: number, packageIndex: number): number {
    return typeIndex * this.packages.length + packageIndex;
  }

  onPriceFocus(typeIndex: number, packageIndex: number): void {
    const control = this.form.controls.prices.at(this.priceIndex(typeIndex, packageIndex));
    control.setValue(control.value.replace(/\./g, ''));
  }

  onPriceBlur(typeIndex: number, packageIndex: number): void {
    const control = this.form.controls.prices.at(this.priceIndex(typeIndex, packageIndex));
    if (control.invalid || !control.value.trim()) return;
    const cents = this.parseBrlCents(control.value);
    if (cents !== null) control.setValue(this.formatBrl(cents));
  }

  private parseBrlCents(value: string): number | null {
    const amount = Number(value.trim().replace(/\./g, '').replace(',', '.'));
    const cents = Math.round(amount * 100);
    return Number.isFinite(amount) && Number.isSafeInteger(cents) ? cents : null;
  }

  private formatBrl(cents: number): string {
    return new Intl.NumberFormat('pt-BR', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(cents / 100);
  }
}
