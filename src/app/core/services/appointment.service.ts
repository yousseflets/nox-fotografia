import { Injectable, inject } from '@angular/core';
import {
  Firestore,
  collection,
  doc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  where,
} from '@angular/fire/firestore';
import { DocumentSnapshot, Transaction } from 'firebase/firestore';
import { Observable } from 'rxjs';
import { Functions, httpsCallable } from '@angular/fire/functions';
import { Appointment } from '../models/appointment.model';
import type { AppointmentPricePackageId } from '../models/appointment-pricing.model';

export interface OnlineAppointmentInput {
  clientName: string;
  phone: string;
  email: string;
  type: string;
  packageId: AppointmentPricePackageId;
  date: string;
  time: string;
  notes?: string;
}

@Injectable({ providedIn: 'root' })
export class AppointmentService {
  private readonly firestore = inject(Firestore);
  private readonly functions = inject(Functions);
  private readonly getAvailability = httpsCallable<{ date: string }, { availableTimes: string[] }>(
    this.functions,
    'getPublicAppointmentAvailability'
  );
  private readonly createAppointment = httpsCallable<
    OnlineAppointmentInput,
    { emailQueued: boolean }
  >(this.functions, 'createPublicAppointment');

  getAll(): Observable<Appointment[]> {
    const q = query(collection(this.firestore, 'appointments'));

    return new Observable<Appointment[]>((subscriber) => {
      const unsub = onSnapshot(
        q,
        (snap) => {
          const items = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Appointment);
          items.sort((a, b) => {
            const byDate = (b.date || '').localeCompare(a.date || '');
            if (byDate !== 0) return byDate;
            return (b.time || '').localeCompare(a.time || '');
          });
          subscriber.next(items);
        },
        (err) => {
          console.error('[AppointmentService.getAll]', err);
          subscriber.error(err);
        }
      );
      return () => unsub();
    });
  }

  async create(data: Omit<Appointment, 'id'>): Promise<string> {
    const appointmentRef = doc(collection(this.firestore, 'appointments'));
    const slotRef = this.slotRef(data.date, data.time);
    const sameDay =
      data.date && data.time && data.status !== 'cancelled'
        ? await getDocs(
            query(collection(this.firestore, 'appointments'), where('date', '==', data.date))
          )
        : undefined;
    const appointmentTaken = !!sameDay?.docs.some(
      (item) => item.data()['time'] === data.time && item.data()['status'] !== 'cancelled'
    );
    if (appointmentTaken) throw new Error('Este hor\u00e1rio j\u00e1 est\u00e1 reservado.');

    await runTransaction(this.firestore, async (transaction) => {
      const slot = slotRef ? await transaction.get(slotRef) : undefined;
      const slotTaken =
        slotRef && slot
          ? await this.slotHasActiveOwner(transaction, slot, data.date, data.time || '')
          : false;

      if (data.status !== 'cancelled' && slotTaken) {
        throw new Error('Este hor\u00e1rio j\u00e1 est\u00e1 reservado.');
      }

      transaction.set(appointmentRef, data);
      if (slotRef && data.status !== 'cancelled') {
        transaction.set(slotRef, {
          appointmentId: appointmentRef.id,
          date: data.date,
          time: data.time,
        });
      }
    });

    return appointmentRef.id;
  }

  async getAvailableTimes(date: string): Promise<string[]> {
    const result = await this.getAvailability({ date });
    return result.data.availableTimes;
  }

  async createOnline(
    data: OnlineAppointmentInput
  ): Promise<{ emailQueued: boolean }> {
    const result = await this.createAppointment(data);
    return result.data;
  }

  update(id: string, data: Omit<Appointment, 'id' | 'createdAt'>): Promise<void> {
    const appointmentRef = doc(this.firestore, `appointments/${id}`);
    const sameDay =
      data.date && data.time && data.status !== 'cancelled'
        ? getDocs(
            query(collection(this.firestore, 'appointments'), where('date', '==', data.date))
          )
        : Promise.resolve(undefined);

    return sameDay.then((appointmentsOnDate) => {
      const appointmentTaken = !!appointmentsOnDate?.docs.some(
        (item) =>
          item.id !== id &&
          item.data()['time'] === data.time &&
          item.data()['status'] !== 'cancelled'
      );
      if (appointmentTaken) throw new Error('Este hor\u00e1rio j\u00e1 est\u00e1 reservado.');

      return runTransaction(this.firestore, async (transaction) => {
        const current = await transaction.get(appointmentRef);
        if (!current.exists()) throw new Error('Agendamento n\u00e3o encontrado.');

        const previous = current.data() as Appointment;
        const previousSlotRef = this.slotRef(previous.date, previous.time);
        const nextSlotRef = this.slotRef(data.date, data.time);
        const previousSlot =
          previousSlotRef && previousSlotRef.path !== nextSlotRef?.path
            ? await transaction.get(previousSlotRef)
            : undefined;
        const nextSlot = nextSlotRef ? await transaction.get(nextSlotRef) : undefined;
        const slotTaken =
          nextSlotRef && nextSlot
            ? await this.slotHasActiveOwner(transaction, nextSlot, data.date, data.time || '', id)
            : false;

        if (data.status !== 'cancelled' && slotTaken) {
          throw new Error('Este hor\u00e1rio j\u00e1 est\u00e1 reservado.');
        }

        transaction.update(appointmentRef, { ...data });
        if (
          previousSlotRef &&
          previousSlotRef.path !== nextSlotRef?.path &&
          previousSlot?.data()?.['appointmentId'] === id
        ) {
          transaction.delete(previousSlotRef);
        }
        if (nextSlotRef && data.status !== 'cancelled') {
          transaction.set(nextSlotRef, { appointmentId: id, date: data.date, time: data.time });
        } else if (
          previousSlotRef &&
          previousSlotRef.path === nextSlotRef?.path &&
          nextSlot?.data()?.['appointmentId'] === id
        ) {
          transaction.delete(previousSlotRef);
        }
      });
    });
  }

  delete(id: string): Promise<void> {
    const appointmentRef = doc(this.firestore, `appointments/${id}`);
    return runTransaction(this.firestore, async (transaction) => {
      const appointment = await transaction.get(appointmentRef);
      if (!appointment.exists()) return;

      const data = appointment.data() as Appointment;
      const slotRef = this.slotRef(data.date, data.time);
      const slot = slotRef ? await transaction.get(slotRef) : undefined;
      transaction.delete(appointmentRef);
      if (slotRef && slot?.data()?.['appointmentId'] === id) {
        transaction.delete(slotRef);
      }
    });
  }

  private slotRef(date: string, time?: string) {
    if (!date || !time) return null;
    return doc(
      this.firestore,
      'appointmentSlots',
      `${date}_${time.replace(':', '-')}`
    );
  }

  private async slotHasActiveOwner(
    transaction: Transaction,
    slot: DocumentSnapshot,
    date: string,
    time: string,
    ignoredAppointmentId = ''
  ): Promise<boolean> {
    const ownerId = String(slot.data()?.['appointmentId'] || '');
    if (!ownerId || ownerId === ignoredAppointmentId) return false;

    const owner = await transaction.get(doc(this.firestore, `appointments/${ownerId}`));
    const data = owner.data();
    return (
      owner.exists() &&
      data?.['status'] !== 'cancelled' &&
      data?.['date'] === date &&
      data?.['time'] === time
    );
  }
}
