import { Component, computed, inject, signal } from '@angular/core';
import { AsyncPipe } from '@angular/common';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, filter, of, switchMap, tap } from 'rxjs';
import { AuthService } from '../../../core/services/auth.service';
import { Appointment, formatAppointmentWhen } from '../../../core/models/appointment.model';
import { AppointmentService } from '../../../core/services/appointment.service';

@Component({
  selector: 'app-admin-layout',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, AsyncPipe],
  templateUrl: './admin-layout.component.html',
  styleUrl: './admin-layout.component.scss',
})
export class AdminLayoutComponent {
  readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly appointments = inject(AppointmentService);

  readonly configOpen = signal(this.isConfigSection());
  readonly notificationsOpen = signal(false);
  private readonly notificationTick = signal(0);
  readonly notificationError = signal('');
  readonly appointmentList = toSignal(
    toObservable(this.notificationTick).pipe(
      switchMap(() =>
        this.appointments.getAll().pipe(
          tap(() => this.notificationError.set('')),
          catchError((err) => {
            console.error('[AdminLayout.notifications]', err);
            this.notificationError.set('N\u00e3o foi poss\u00edvel carregar as notifica\u00e7\u00f5es.');
            return of([] as Appointment[]);
          })
        )
      )
    ),
    { initialValue: [] as Appointment[] }
  );
  readonly onlineNotifications = computed(() =>
    this.appointmentList().filter(
      (item) => item.bookingSource === 'online' && item.status === 'pending'
    )
  );
  readonly formatWhen = formatAppointmentWhen;

  constructor() {
    this.router.events
      .pipe(filter((event): event is NavigationEnd => event instanceof NavigationEnd))
      .subscribe(() => {
        if (this.isConfigSection()) this.configOpen.set(true);
      });
  }

  isConfigSection() {
    const url = this.router.url;
    return (
      url.startsWith('/admin/depoimentos') ||
      url.startsWith('/admin/galeria') ||
      url.startsWith('/admin/valores') ||
      url.startsWith('/admin/portfolio-categorias') ||
      url.startsWith('/admin/portfolio-fotos')
    );
  }

  toggleConfig() {
    this.configOpen.update((open) => !open);
  }

  toggleNotifications() {
    this.notificationsOpen.update((open) => !open);
  }

  closeNotifications() {
    this.notificationsOpen.set(false);
  }

  openNotification(item: Appointment) {
    this.closeNotifications();
    void this.router.navigate(['/admin/agenda'], { queryParams: { date: item.date } });
  }

  reloadNotifications() {
    this.notificationError.set('');
    this.notificationTick.update((tick) => tick + 1);
  }

  async logout() {
    await this.auth.logout();
    await this.router.navigateByUrl('/login');
  }
}
