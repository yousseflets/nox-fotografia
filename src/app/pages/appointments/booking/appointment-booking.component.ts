import { Component, computed, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { FirebaseError } from 'firebase/app';
import {
  APPOINTMENT_TYPES,
  buildCalendarWeeks,
  CALENDAR_MONTHS,
  CALENDAR_WEEKDAYS,
  CalendarDay,
  formatAppointmentPrice,
  formatDateKey,
} from '../../../core/models/appointment.model';
import type { AppointmentType } from '../../../core/models/appointment.model';
import {
  APPOINTMENT_CUSTOM_PRODUCTS,
  APPOINTMENT_PAYMENT_OPTIONS,
  APPOINTMENT_PRICE_PACKAGES,
  AppointmentPricePackageId,
} from '../../../core/models/appointment-pricing.model';
import { AppointmentService } from '../../../core/services/appointment.service';
import { AppointmentPricingService } from '../../../core/services/appointment-pricing.service';
import type { AppointmentPrices } from '../../../core/services/appointment-pricing.service';

@Component({
  selector: 'app-appointment-booking',
  standalone: true,
  imports: [ReactiveFormsModule, RouterLink],
  templateUrl: './appointment-booking.component.html',
  styleUrl: './appointment-booking.component.scss',
})
export class AppointmentBookingComponent {
  private readonly fb = inject(FormBuilder);
  private readonly appointments = inject(AppointmentService);
  private readonly pricing = inject(AppointmentPricingService);

  private readonly firstAllowedDate = this.getFirstAllowedDate();
  readonly minimumDate = formatDateKey(this.firstAllowedDate);
  readonly calendarOpen = signal(false);
  readonly viewYear = signal(this.firstAllowedDate.getFullYear());
  readonly viewMonth = signal(this.firstAllowedDate.getMonth());
  readonly weekdays = CALENDAR_WEEKDAYS;
  readonly calendarWeeks = computed(() => buildCalendarWeeks(this.viewYear(), this.viewMonth()));
  readonly monthLabel = computed(
    () => `${CALENDAR_MONTHS[this.viewMonth()]} ${this.viewYear()}`
  );
  readonly canGoPreviousMonth = computed(
    () =>
      this.viewYear() > this.firstAllowedDate.getFullYear() ||
      (this.viewYear() === this.firstAllowedDate.getFullYear() &&
        this.viewMonth() > this.firstAllowedDate.getMonth())
  );
  readonly availableTimes = signal<string[]>([]);
  readonly loadingTimes = signal(false);
  readonly submitting = signal(false);
  readonly availabilityError = signal('');
  readonly error = signal('');
  readonly success = signal('');
  readonly emailWarning = signal(false);
  readonly selectedDateLabel = signal('');
  readonly selectedType = signal<AppointmentType | ''>('');
  readonly selectedPackageId = signal<AppointmentPricePackageId | ''>('');
  readonly prices = signal<AppointmentPrices | null>(null);
  readonly pricingLoading = signal(true);
  readonly pricingError = signal('');

  readonly sessionTypes = APPOINTMENT_TYPES;
  readonly pricePackages = APPOINTMENT_PRICE_PACKAGES;
  readonly paymentOptions = APPOINTMENT_PAYMENT_OPTIONS;
  readonly customProducts = APPOINTMENT_CUSTOM_PRODUCTS;
  readonly selectedPackages = computed(() => {
    const type = this.selectedType();
    if (!type) return [];
    const prices = this.prices()?.[type];
    return this.pricePackages.map((pricePackage) => ({
      ...pricePackage,
      priceCents: prices?.[pricePackage.id],
    }));
  });
  readonly selectedPackage = computed(() =>
    this.pricePackages.find((pricePackage) => pricePackage.id === this.selectedPackageId())
  );

  readonly form = this.fb.nonNullable.group({
    clientName: ['', [Validators.required, Validators.maxLength(120)]],
    phone: ['', [Validators.required, Validators.maxLength(30)]],
    email: ['', [Validators.required, Validators.email, Validators.maxLength(254)]],
    date: ['', Validators.required],
    time: ['', Validators.required],
    type: ['', Validators.required],
    notes: ['', Validators.maxLength(1000)],
  });

  constructor() {
    void this.loadPrices();
  }

  showNotesField(): boolean {
    return ['Aniversário', 'Evento', 'Outro'].includes(this.selectedType());
  }

  onTypeChange(): void {
    const selectedType = this.sessionTypes.find(
      (type) => type === this.form.controls.type.value
    );
    this.selectedType.set(selectedType ?? '');
    this.selectedPackageId.set('');
    if (!this.showNotesField()) {
      this.form.controls.notes.setValue('');
    }
  }

  selectPackage(packageId: AppointmentPricePackageId): void {
    this.selectedPackageId.set(packageId);
    this.error.set('');
  }

  async loadPrices(): Promise<void> {
    this.pricingLoading.set(true);
    this.pricingError.set('');
    try {
      this.prices.set(await this.pricing.getPrices());
    } catch (err) {
      console.error('[AppointmentBooking.loadPrices]', err);
      this.pricingError.set(
        'Não foi possível carregar os valores agora. Você ainda pode solicitar o agendamento; nossa equipe confirma os preços.'
      );
    } finally {
      this.pricingLoading.set(false);
    }
  }

  formatPrice(cents: number): string {
    return formatAppointmentPrice(cents);
  }

  canSubmit(): boolean {
    return (
      !this.submitting() &&
      !this.loadingTimes() &&
      !!this.selectedPackageId() &&
      this.availableTimes().includes(this.form.controls.time.value)
    );
  }

  toggleCalendar(): void {
    this.calendarOpen.update((open) => !open);
  }

  previousMonth(): void {
    if (!this.canGoPreviousMonth()) return;
    if (this.viewMonth() === 0) {
      this.viewMonth.set(11);
      this.viewYear.update((year) => year - 1);
    } else {
      this.viewMonth.update((month) => month - 1);
    }
  }

  nextMonth(): void {
    if (this.viewMonth() === 11) {
      this.viewMonth.set(0);
      this.viewYear.update((year) => year + 1);
    } else {
      this.viewMonth.update((month) => month + 1);
    }
  }

  selectDate(day: CalendarDay): void {
    if (day.key < this.minimumDate) return;
    this.form.controls.date.setValue(day.key);
    const [year, month, date] = day.key.split('-');
    this.selectedDateLabel.set(`${date}/${month}/${year}`);
    this.viewYear.set(Number(day.key.slice(0, 4)));
    this.viewMonth.set(Number(day.key.slice(5, 7)) - 1);
    this.calendarOpen.set(false);
    void this.loadAvailableTimes();
  }

  async loadAvailableTimes(): Promise<void> {
    const date = this.form.controls.date.value;
    this.form.controls.time.setValue('');
    this.availableTimes.set([]);
    this.availabilityError.set('');
    this.error.set('');
    this.success.set('');
    if (!date) return;
    if (date < this.minimumDate) {
      this.availabilityError.set('Escolha uma data a partir de dois dias de hoje.');
      return;
    }

    this.loadingTimes.set(true);
    try {
      this.availableTimes.set(await this.appointments.getAvailableTimes(date));
      if (!this.availableTimes().length) {
        this.availabilityError.set('N\u00e3o h\u00e1 hor\u00e1rios dispon\u00edveis nesta data.');
      }
    } catch (err) {
      console.error('[AppointmentBooking.loadAvailableTimes]', err);
      if (
        err instanceof FirebaseError &&
        ['functions/internal', 'functions/not-found', 'functions/unavailable'].includes(err.code)
      ) {
        this.availabilityError.set(
          'O servi\u00e7o de hor\u00e1rios est\u00e1 indispon\u00edvel. Publique as Cloud Functions do Firebase e tente novamente.'
        );
      } else {
        this.availabilityError.set('N\u00e3o foi poss\u00edvel consultar os hor\u00e1rios. Tente novamente.');
      }
    } finally {
      this.loadingTimes.set(false);
    }
  }

  async submit(): Promise<void> {
    if (this.form.invalid || !this.availableTimes().includes(this.form.controls.time.value)) {
      this.form.markAllAsTouched();
      return;
    }
    if (this.form.controls.date.value < this.minimumDate) {
      this.error.set('O agendamento deve ser feito com pelo menos dois dias de anteced\u00eancia.');
      return;
    }
    const packageId = this.selectedPackageId();
    if (!packageId) {
      this.error.set('Selecione um pacote para continuar.');
      return;
    }

    this.submitting.set(true);
    this.error.set('');
    this.success.set('');
    this.emailWarning.set(false);

    const value = this.form.getRawValue();
    try {
      const result = await this.appointments.createOnline({
        ...value,
        packageId,
        clientName: value.clientName.trim(),
        phone: value.phone.trim(),
        email: value.email.trim(),
        notes: this.showNotesField() ? value.notes.trim() : '',
      });
      this.success.set(
        result.emailQueued
          ? 'Agendamento solicitado! Enviamos a confirma\u00e7\u00e3o para o seu e-mail.'
          : 'Agendamento solicitado e registrado na agenda da equipe.'
      );
      this.emailWarning.set(!result.emailQueued);
      this.form.reset();
      this.selectedDateLabel.set('');
      this.selectedType.set('');
      this.selectedPackageId.set('');
      this.availableTimes.set([]);
    } catch (err) {
      console.error('[AppointmentBooking.submit]', err);
      if (err instanceof FirebaseError && err.code === 'functions/already-exists') {
        await this.loadAvailableTimes();
        this.error.set('Este hor\u00e1rio acabou de ser reservado. Escolha outro hor\u00e1rio.');
      } else if (err instanceof FirebaseError && err.code === 'functions/invalid-argument') {
        this.error.set('Confira os dados informados e escolha um hor\u00e1rio dispon\u00edvel entre 8h e 18h.');
      } else {
        this.error.set('N\u00e3o foi poss\u00edvel concluir o agendamento. Tente novamente.');
      }
    } finally {
      this.submitting.set(false);
    }
  }

  private getFirstAllowedDate(): Date {
    const date = new Date();
    date.setDate(date.getDate() + 2);
    return date;
  }
}
