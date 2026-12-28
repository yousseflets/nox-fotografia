import { randomBytes, timingSafeEqual } from 'crypto';
import { initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Firestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { onCall, onRequest, HttpsError } from 'firebase-functions/v2/https';
import { defineString } from 'firebase-functions/params';
import { setGlobalOptions } from 'firebase-functions/v2';

initializeApp();
setGlobalOptions({ region: 'us-central1' });

const siteUrl = defineString('SITE_URL', {
  default: 'https://www.nox-fotografia.com.br',
});
const infinitePayHandle = defineString('INFINITEPAY_HANDLE', {
  default: 'thaisroza',
});
const appointmentAdminEmail = defineString('APPOINTMENT_ADMIN_EMAIL', {
  default: 'thataroza@gmail.com',
});

const INFINITE_PAY_API = 'https://api.checkout.infinitepay.io';
const APPOINTMENT_TIMES = Array.from({ length: 11 }, (_, index) =>
  `${String(index + 8).padStart(2, '0')}:00`
);
const APPOINTMENT_TYPES = new Set([
  'Gestante',
  'Casal',
  'Família',
  'Retrato',
  'Aniversário',
  'Evento',
  'Outro',
]);
const APPOINTMENT_PACKAGES = [
  { id: 'eclipse', name: 'Eclipse' },
  { id: 'lunar', name: 'Luar' },
  { id: 'meteor', name: 'Meteoro' },
] as const;

type Buyer = { name: string; email: string; phone: string; cpf: string };
type PaymentMethod = 'pix' | 'credit_card';

type CheckoutInput = {
  eventId: string;
  photoIds: string[];
  buyer: Buyer;
  paymentMethod?: PaymentMethod;
};

type OrderItem = {
  photoId: string;
  eventId: string;
  filename: string;
  previewUrl: string;
  priceCents: number;
};

function formatPriceBRL(cents: number): string {
  return (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function onlyDigits(value: string): string {
  return String(value || '').replace(/\D/g, '');
}

function newAccessToken(): string {
  return randomBytes(24).toString('hex');
}

function formatPhoneBR(phone: string): string {
  const digits = onlyDigits(phone);
  if (digits.startsWith('55') && digits.length >= 12) return `+${digits}`;
  if (digits.length >= 10) return `+55${digits}`;
  return `+55${digits}`;
}

function webhookBaseUrl(): string {
  return `https://us-central1-${process.env.GCLOUD_PROJECT}.cloudfunctions.net`;
}

async function loadOrderItems(
  db: Firestore,
  eventId: string,
  photoIds: string[],
  priceCents: number
): Promise<{ items: OrderItem[]; eventTitle: string }> {
  const eventSnap = await db.doc(`saleEvents/${eventId}`).get();
  if (!eventSnap.exists) {
    throw new HttpsError('not-found', 'Evento nao encontrado.');
  }
  const event = eventSnap.data()!;
  if (!event['active']) {
    throw new HttpsError('failed-precondition', 'Evento indisponivel.');
  }
  if (!Number.isFinite(priceCents) || priceCents < 1) {
    throw new HttpsError('failed-precondition', 'Preco do evento invalido.');
  }

  const photoSnaps = await Promise.all(
    photoIds.map((id) => db.doc(`salePhotos/${id}`).get())
  );
  const items: OrderItem[] = photoSnaps.map((snap, i) => {
    if (!snap.exists) {
      throw new HttpsError('not-found', `Foto nao encontrada: ${photoIds[i]}`);
    }
    const photo = snap.data() as Record<string, unknown>;
    if (photo['eventId'] !== eventId) {
      throw new HttpsError('invalid-argument', 'Foto nao pertence ao evento.');
    }
    return {
      photoId: snap.id,
      eventId,
      filename: String(photo['filename'] || snap.id),
      previewUrl: String(photo['thumbUrl'] || photo['previewUrl'] || ''),
      priceCents,
    };
  });

  return { items, eventTitle: String(event['title'] || '') };
}

async function getStorageDownloadUrl(storagePath: string): Promise<string> {
  const bucket = getStorage().bucket();
  const file = bucket.file(storagePath);
  const [metadata] = await file.getMetadata();
  const meta = (metadata.metadata || {}) as Record<string, string>;
  let token = String(meta.firebaseStorageDownloadTokens || '').split(',')[0].trim();
  if (!token) {
    token = randomBytes(16).toString('hex');
    await file.setMetadata({
      metadata: { ...meta, firebaseStorageDownloadTokens: token },
    });
  }
  const encoded = encodeURIComponent(storagePath);
  return `https://firebasestorage.googleapis.com/v0/b/${bucket.name}/o/${encoded}?alt=media&token=${token}`;
}

async function buildDownloadFiles(
  db: Firestore,
  order: FirebaseFirestore.DocumentData
): Promise<{ photoId?: string; filename: string; url: string }[]> {
  const items = Array.isArray(order['items']) ? order['items'] : [];
  const files: { photoId?: string; filename: string; url: string }[] = [];

  for (const item of items) {
    const photoId = String(item?.photoId || '');
    if (!photoId) continue;
    const photoSnap = await db.doc(`salePhotos/${photoId}`).get();
    if (!photoSnap.exists) continue;
    const photo = photoSnap.data()!;
    const storagePath = String(photo['storagePath'] || '');
    const filename = String(photo['filename'] || item.filename || photoId);
    if (!storagePath) continue;

    const url = await getStorageDownloadUrl(storagePath);
    files.push({ photoId, filename, url });
  }

  return files;
}

async function fulfillOrderDownloads(
  db: Firestore,
  orderId: string,
  order: FirebaseFirestore.DocumentData
): Promise<{ filename: string; url: string }[]> {
  const existing = Array.isArray(order['downloadFiles']) ? order['downloadFiles'] : [];
  if (existing.length) {
    return existing as { filename: string; url: string }[];
  }

  const files = await buildDownloadFiles(db, order);
  if (files.length) {
    await db.doc(`orders/${orderId}`).update({ downloadFiles: files });
  }
  return files;
}

async function markOrderPaidAndFulfill(
  orderId: string,
  extra: Record<string, unknown>
): Promise<boolean> {
  const db = getFirestore();
  const orderRef = db.doc(`orders/${orderId}`);
  const orderSnap = await orderRef.get();
  if (!orderSnap.exists) return false;

  const order = orderSnap.data()!;
  const alreadyPaid = order['status'] === 'paid';

  if (!alreadyPaid) {
    await orderRef.update({
      status: 'paid',
      paidAt: new Date().toISOString(),
      updatedAt: FieldValue.serverTimestamp(),
      ...extra,
    });
  } else if (Object.keys(extra).length) {
    await orderRef.update({ ...extra, updatedAt: FieldValue.serverTimestamp() });
  }

  const freshSnap = await orderRef.get();
  const fresh = freshSnap.data()!;
  await fulfillOrderDownloads(db, orderId, fresh);

  if (!alreadyPaid) {
    const buyer = (order['buyer'] || {}) as { email?: string; name?: string };
    await enqueuePaidEmail({
      to: String(buyer.email || ''),
      name: String(buyer.name || ''),
      eventTitle: String(order['eventTitle'] || ''),
      orderId,
      accessToken: String(order['accessToken'] || ''),
      totalCents: Number(order['totalCents'] || 0),
    });
  }

  return true;
}

async function createInfinitePayLink(body: Record<string, unknown>): Promise<{
  checkoutUrl: string;
  slug?: string;
}> {
  const res = await fetch(`${INFINITE_PAY_API}/links`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok) {
    const message = String(data['message'] || 'Erro ao criar checkout InfinitePay.');
    throw new HttpsError('failed-precondition', message);
  }

  const checkoutUrl = String(data['checkout_url'] || data['url'] || data['link'] || '');
  if (!checkoutUrl) {
    throw new HttpsError('internal', 'InfinitePay nao retornou link de checkout.');
  }

  return {
    checkoutUrl,
    slug: data['slug'] ? String(data['slug']) : undefined,
  };
}

async function checkInfinitePayPayment(input: {
  handle: string;
  order_nsu: string;
  transaction_nsu: string;
  slug: string;
}): Promise<{ paid: boolean; capture_method?: string }> {
  const res = await fetch(`${INFINITE_PAY_API}/payment_check`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = (await res.json()) as Record<string, unknown>;
  if (!res.ok || !data['success']) {
    return { paid: false };
  }
  return {
    paid: !!data['paid'],
    capture_method: data['capture_method'] ? String(data['capture_method']) : undefined,
  };
}

function paymentMethodFromCapture(capture?: string): PaymentMethod {
  return capture === 'credit_card' ? 'credit_card' : 'pix';
}

export const createInfinitePayCheckout = onCall({ cors: true }, async (request) => {
  const data = request.data as CheckoutInput;
  const eventId = String(data?.eventId || '').trim();
  const photoIds = Array.isArray(data?.photoIds)
    ? [...new Set(data.photoIds.map((id) => String(id).trim()).filter(Boolean))]
    : [];
  const buyer = data?.buyer;

  if (!eventId || !photoIds.length) {
    throw new HttpsError('invalid-argument', 'Evento e fotos sao obrigatorios.');
  }
  if (!buyer?.name?.trim() || !buyer?.email?.trim() || !buyer?.phone?.trim()) {
    throw new HttpsError('invalid-argument', 'Dados do comprador incompletos.');
  }
  const cpf = onlyDigits(buyer.cpf || '');
  if (cpf.length < 11) {
    throw new HttpsError('invalid-argument', 'CPF invalido.');
  }

  const db = getFirestore();
  const eventSnap = await db.doc(`saleEvents/${eventId}`).get();
  if (!eventSnap.exists) {
    throw new HttpsError('not-found', 'Evento nao encontrado.');
  }
  const priceCents = Number(eventSnap.data()!['priceCents']);
  const { items, eventTitle } = await loadOrderItems(db, eventId, photoIds, priceCents);

  const accessToken = newAccessToken();
  const orderRef = db.collection('orders').doc();
  const orderId = orderRef.id;
  const base = siteUrl.value().replace(/\/$/, '');
  const returnUrl = `${base}/fotos/pedido/${orderId}?token=${accessToken}`;
  const handle = infinitePayHandle.value().replace(/^\$/, '').trim();

  if (!handle) {
    throw new HttpsError('failed-precondition', 'InfinitePay handle nao configurado.');
  }

  const { checkoutUrl, slug } = await createInfinitePayLink({
    handle,
    order_nsu: orderId,
    redirect_url: returnUrl,
    webhook_url: `${webhookBaseUrl()}/infinitepayWebhook`,
    customer: {
      name: buyer.name.trim(),
      email: buyer.email.trim().toLowerCase(),
      phone_number: formatPhoneBR(buyer.phone),
    },
    items: items.map((item) => ({
      quantity: 1,
      price: item.priceCents,
      description: `${eventTitle} â€” ${item.filename}`.slice(0, 250),
    })),
  });

  await orderRef.set({
    eventId,
    eventTitle,
    items,
    buyer: {
      name: buyer.name.trim(),
      email: buyer.email.trim().toLowerCase(),
      phone: buyer.phone.trim(),
      cpf,
    },
    paymentProvider: 'infinitepay',
    paymentMethod: 'pix',
    status: 'pending',
    totalCents: items.length * priceCents,
    accessToken,
    checkoutUrl,
    ipSlug: slug || '',
    createdAt: new Date().toISOString(),
  });

  return { orderId, accessToken, checkoutUrl };
});

export const syncInfinitePayPayment = onCall({ cors: true }, async (request) => {
  const orderId = String(request.data?.orderId || '').trim();
  const accessToken = String(request.data?.accessToken || '').trim();
  const slug = String(request.data?.slug || '').trim();
  const transactionNsu = String(request.data?.transactionNsu || '').trim();

  if (!orderId || !accessToken) {
    throw new HttpsError('invalid-argument', 'Pedido e token obrigatorios.');
  }

  const db = getFirestore();
  const orderSnap = await db.doc(`orders/${orderId}`).get();
  if (!orderSnap.exists) {
    throw new HttpsError('not-found', 'Pedido nao encontrado.');
  }

  const order = orderSnap.data()!;
  const expected = String(order['accessToken'] || '');
  if (!tokensMatch(expected, accessToken)) {
    throw new HttpsError('permission-denied', 'Token invalido.');
  }

  if (order['status'] === 'paid') {
    await fulfillOrderDownloads(db, orderId, order);
    return { paid: true };
  }

  const resolvedSlug = slug || String(order['ipSlug'] || '').trim();
  const resolvedTxn = transactionNsu || String(order['ipTransactionNsu'] || '').trim();
  if (!resolvedSlug || !resolvedTxn) {
    return { paid: false };
  }

  const handle = infinitePayHandle.value().replace(/^\$/, '').trim();
  const check = await checkInfinitePayPayment({
    handle,
    order_nsu: orderId,
    transaction_nsu: resolvedTxn,
    slug: resolvedSlug,
  });

  if (!check.paid) {
    return { paid: false };
  }

  await markOrderPaidAndFulfill(orderId, {
    paymentProvider: 'infinitepay',
    paymentMethod: paymentMethodFromCapture(check.capture_method),
    ipSlug: resolvedSlug,
    ipTransactionNsu: resolvedTxn,
  });

  return { paid: true };
});

export const infinitepayWebhook = onRequest({ cors: false }, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ success: false, message: 'Method not allowed' });
    return;
  }

  try {
    const body = (req.body || {}) as Record<string, unknown>;
    const orderId = String(body['order_nsu'] || '').trim();
    if (!orderId) {
      res.status(400).json({ success: false, message: 'order_nsu ausente' });
      return;
    }

    const db = getFirestore();
    const orderSnap = await db.doc(`orders/${orderId}`).get();
    if (!orderSnap.exists) {
      res.status(400).json({ success: false, message: 'Pedido nao encontrado' });
      return;
    }

    const order = orderSnap.data()!;
    if (order['status'] === 'paid') {
      res.status(200).json({ success: true, message: null });
      return;
    }

    const capture = body['capture_method'] ? String(body['capture_method']) : undefined;
    const slug = body['invoice_slug'] ? String(body['invoice_slug']) : String(order['ipSlug'] || '');
    const transactionNsu = body['transaction_nsu'] ? String(body['transaction_nsu']) : '';

    if (transactionNsu && slug) {
      const handle = infinitePayHandle.value().replace(/^\$/, '').trim();
      const check = await checkInfinitePayPayment({
        handle,
        order_nsu: orderId,
        transaction_nsu: transactionNsu,
        slug,
      });
      if (!check.paid) {
        res.status(200).json({ success: true, message: null });
        return;
      }
    }

    await markOrderPaidAndFulfill(orderId, {
      paymentProvider: 'infinitepay',
      paymentMethod: paymentMethodFromCapture(capture),
      ipSlug: slug,
      ipTransactionNsu: transactionNsu,
    });

    res.status(200).json({ success: true, message: null });
  } catch (err) {
    console.error('[infinitepayWebhook]', err);
    res.status(400).json({ success: false, message: 'Erro ao processar webhook' });
  }
});

export const getOrderDownloads = onCall({ cors: true }, async (request) => {
  const orderId = String(request.data?.orderId || '').trim();
  const accessToken = String(request.data?.accessToken || '').trim();
  if (!orderId || !accessToken) {
    throw new HttpsError('invalid-argument', 'Pedido e token obrigatorios.');
  }

  const db = getFirestore();
  const orderSnap = await db.doc(`orders/${orderId}`).get();
  if (!orderSnap.exists) {
    throw new HttpsError('not-found', 'Pedido nao encontrado.');
  }
  const order = orderSnap.data()!;
  if (order['status'] !== 'paid') {
    throw new HttpsError('failed-precondition', 'Pagamento ainda nao aprovado.');
  }

  const expected = String(order['accessToken'] || '');
  if (!tokensMatch(expected, accessToken)) {
    throw new HttpsError('permission-denied', 'Token invalido.');
  }

  const files = await fulfillOrderDownloads(db, orderId, order);
  return { files };
});

export const getPublicAppointmentAvailability = onCall({ cors: true }, async (request) => {
  const date = String(request.data?.date || '').trim();
  if (!isValidAppointmentDate(date) || date < getMinimumAppointmentDate()) {
    throw new HttpsError('invalid-argument', 'Data do agendamento invalida.');
  }

  const appointments = await getFirestore()
    .collection('appointments')
    .where('date', '==', date)
    .get();
  const busyTimes = new Set(
    appointments.docs
      .filter((appointment) => appointment.data()['status'] !== 'cancelled')
      .map((appointment) => String(appointment.data()['time'] || ''))
  );

  return {
    availableTimes: APPOINTMENT_TIMES.filter((time) => !busyTimes.has(time)),
  };
});

export const createPublicAppointment = onCall({ cors: true }, async (request) => {
  const input = request.data || {};
  const clientName = String(input.clientName || '').trim();
  const phone = String(input.phone || '').trim();
  const email = String(input.email || '').trim().toLowerCase();
  const type = String(input.type || '').trim();
  const packageId = String(input.packageId || '').trim();
  const date = String(input.date || '').trim();
  const time = String(input.time || '').trim();
  const notes = String(input.notes || '').trim();
  const pricePackage = APPOINTMENT_PACKAGES.find((item) => item.id === packageId);

  if (
    !clientName ||
    clientName.length > 120 ||
    !phone ||
    phone.length > 30 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    email.length > 254 ||
    !type ||
    !APPOINTMENT_TYPES.has(type) ||
    !pricePackage ||
    !isValidAppointmentDate(date) ||
    date < getMinimumAppointmentDate() ||
    !APPOINTMENT_TIMES.includes(time) ||
    notes.length > 1000
  ) {
    throw new HttpsError('invalid-argument', 'Dados do agendamento invalidos.');
  }

  const db = getFirestore();
  const priceSnapshot = await db.doc('appointmentPrices/byType').get();
  const configuredPrices = priceSnapshot.data()?.['pricesInCents'];
  let configuredPrice: unknown;
  if (configuredPrices !== undefined) {
    if (
      typeof configuredPrices !== 'object' ||
      configuredPrices === null ||
      Array.isArray(configuredPrices)
    ) {
      throw new HttpsError('internal', 'Preços de agendamento configurados inválidos.');
    }

    const typePrices = (configuredPrices as Record<string, unknown>)[type];
    if (typeof typePrices === 'number') {
      if (!Number.isSafeInteger(typePrices) || typePrices < 0) {
        throw new HttpsError('internal', 'Preço de agendamento configurado inválido.');
      }
      if (packageId === 'eclipse') configuredPrice = typePrices;
    } else if (typePrices !== undefined) {
      if (typeof typePrices !== 'object' || typePrices === null || Array.isArray(typePrices)) {
        throw new HttpsError('internal', 'Preços de agendamento configurados inválidos.');
      }
      configuredPrice = (typePrices as Record<string, unknown>)[packageId];
    }
  }

  let packagePriceCents: number | undefined;
  if (configuredPrice !== undefined) {
    if (
      typeof configuredPrice !== 'number' ||
      !Number.isSafeInteger(configuredPrice) ||
      configuredPrice < 0
    ) {
      throw new HttpsError('internal', 'Preço do pacote configurado inválido.');
    }
    packagePriceCents = configuredPrice;
  }

  const id = db.collection('appointments').doc().id;
  const appointmentRef = db.collection('appointments').doc(id);
  const slotRef = db.doc(`appointmentSlots/${date}_${time.replace(':', '-')}`);
  const createdAt = new Date().toISOString();
  const appointment = {
    clientName,
    phone,
    email,
    type,
    packageId,
    packageName: pricePackage.name,
    ...(packagePriceCents !== undefined ? { packagePriceCents } : {}),
    date,
    time,
    status: 'pending',
    createdAt,
    bookingSource: 'online',
    ...(notes ? { notes } : {}),
  };

  await db.runTransaction(async (transaction) => {
    const sameDay = await transaction.get(
      db.collection('appointments').where('date', '==', date)
    );
    const slot = await transaction.get(slotRef);
    if (slot.exists) {
      const ownerId = String(slot.data()?.['appointmentId'] || '');
      if (ownerId) {
        const owner = await transaction.get(db.doc(`appointments/${ownerId}`));
        const ownerData = owner.data();
        if (
          owner.exists &&
          ownerData?.['status'] !== 'cancelled' &&
          ownerData?.['date'] === date &&
          ownerData?.['time'] === time
        ) {
          throw new HttpsError('already-exists', 'Este horario ja foi reservado.');
        }
      }
    }

    const occupied = sameDay.docs.some(
      (doc) =>
        doc.data()['time'] === time &&
        doc.data()['status'] !== 'cancelled'
    );
    if (occupied) {
      throw new HttpsError('already-exists', 'Este horario ja foi reservado.');
    }

    transaction.create(appointmentRef, appointment);
    transaction.set(slotRef, { appointmentId: id, date, time });
  });

  const formattedDate = new Date(`${date}T12:00:00.000Z`).toLocaleDateString('pt-BR', {
    timeZone: 'UTC',
    weekday: 'long',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });
  const emailDetails = {
    clientName,
    phone,
    email,
    type,
    packageName: pricePackage.name,
    packagePriceCents,
    date: formattedDate,
    time,
    notes,
  };
  const mailJobs = [
    enqueueAppointmentEmail({
      to: appointmentAdminEmail.value(),
      subject: `Novo agendamento online - ${clientName}`,
      title: 'Novo agendamento online',
      details: emailDetails,
    }),
    enqueueAppointmentEmail({
      to: email,
      subject: 'NOX Fotografia - Sua data foi reservada',
      title: 'Sua data foi reservada',
      intro:
        'A data e o hor\u00e1rio abaixo foram reservados para voc\u00ea. Nossa equipe entrar\u00e1 em contato caso seja necess\u00e1rio confirmar algum detalhe.',
      details: emailDetails,
    }),
  ];
  const mailResults = await Promise.allSettled(mailJobs);
  const emailQueued = mailResults.every((result) => result.status === 'fulfilled');
  mailResults.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error(
        `[createPublicAppointment] Falha ao enfileirar e-mail ${index === 0 ? 'administrativo' : 'do cliente'}`,
        result.reason
      );
    }
  });

  return { id, emailQueued };
});

export const getAlbumPurchases = onCall({ cors: true }, async (request) => {
  if (!request.auth?.uid) {
    throw new HttpsError('unauthenticated', 'Entre na sua conta para ver as fotos pagas.');
  }

  const albumId = String(request.data?.albumId || '').trim();
  if (!albumId) {
    throw new HttpsError('invalid-argument', 'Album obrigatorio.');
  }

  const db = getFirestore();
  const albumSnap = await db.doc(`albums/${albumId}`).get();
  if (!albumSnap.exists) {
    throw new HttpsError('not-found', 'Album nao encontrado.');
  }

  const album = albumSnap.data()!;
  if (String(album['clientId'] || '') !== request.auth.uid) {
    throw new HttpsError('permission-denied', 'Este album nao e seu.');
  }
  if (album['mode'] !== 'sale') {
    return { files: [] as AlbumPurchaseFile[] };
  }

  const eventId = String(album['saleEventId'] || '');
  if (!eventId) return { files: [] as AlbumPurchaseFile[] };

  const ordersSnap = await db.collection('orders').where('eventId', '==', eventId).get();
  const files: AlbumPurchaseFile[] = [];
  const seen = new Set<string>();

  for (const orderDoc of ordersSnap.docs) {
    const order = orderDoc.data();
    if (order['status'] !== 'paid') continue;
    const purchases = await filesForPaidOrder(db, orderDoc.id, order);
    for (const file of purchases) {
      if (!file.photoId || seen.has(file.photoId)) continue;
      seen.add(file.photoId);
      files.push(file);
    }
  }

  return { files };
});

type AlbumPurchaseFile = { photoId: string; filename: string; url: string };

async function filesForPaidOrder(
  db: Firestore,
  orderId: string,
  order: FirebaseFirestore.DocumentData
): Promise<AlbumPurchaseFile[]> {
  const items = Array.isArray(order['items']) ? order['items'] : [];
  const existing = Array.isArray(order['downloadFiles']) ? order['downloadFiles'] : [];
  const result: AlbumPurchaseFile[] = [];
  const nextFiles = [...existing];
  let changed = false;

  for (const item of items) {
    const photoId = String(item?.photoId || '');
    if (!photoId) continue;
    const filename = String(item?.filename || photoId);
    const saved =
      existing.find((file) => String(file?.photoId || '') === photoId) ||
      existing.find((file) => file?.url && String(file?.filename || '') === filename);

    if (saved?.url) {
      result.push({
        photoId,
        filename: String(saved.filename || filename),
        url: String(saved.url),
      });
      continue;
    }

    const photoSnap = await db.doc(`salePhotos/${photoId}`).get();
    if (!photoSnap.exists) continue;
    const storagePath = String(photoSnap.data()?.['storagePath'] || '');
    if (!storagePath) continue;

    const url = await getStorageDownloadUrl(storagePath);
    const file = { photoId, filename, url };
    result.push(file);
    nextFiles.push(file);
    changed = true;
  }

  if (changed) {
    await db.doc(`orders/${orderId}`).update({ downloadFiles: nextFiles });
  }

  return result;
}

async function enqueuePaidEmail(input: {
  to: string;
  name: string;
  eventTitle: string;
  orderId: string;
  accessToken: string;
  totalCents: number;
}): Promise<void> {
  const to = input.to.trim();
  if (!to) return;

  const base = siteUrl.value().replace(/\/$/, '');
  const orderUrl = `${base}/fotos/pedido/${input.orderId}?token=${input.accessToken}`;
  const name = input.name.trim() || 'cliente';
  const total = formatPriceBRL(input.totalCents);
  const subject = `NOX Fotografia â€” Pagamento confirmado (${input.eventTitle})`;
  const text = [
    `Ola, ${name}!`,
    '',
    'Seu pagamento foi aprovado.',
    `Evento: ${input.eventTitle}`,
    `Total: ${total}`,
    '',
    `Baixe suas fotos (sem marca d'agua): ${orderUrl}`,
    '',
    'NOX Fotografia',
    'Momentos passam. Memorias permanecem.',
  ].join('\n');

  const html = `
<!DOCTYPE html>
<html lang="pt-BR">
<body style="margin:0;background:#0a0a0a;color:#f5f0e6;font-family:Georgia,serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0a;padding:32px 16px;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="background:#141414;border:1px solid #d4af37;border-radius:12px;padding:28px;">
        <tr><td align="center" style="padding-bottom:16px;">
          <img src="${base}/nox-logo.png" alt="NOX Fotografia" width="120" style="display:block;" />
        </td></tr>
        <tr><td style="color:#d4af37;font-size:22px;padding-bottom:12px;">Pagamento confirmado</td></tr>
        <tr><td style="color:#f5f0e6;font-size:16px;line-height:1.5;padding-bottom:12px;">
          Ola, ${escapeHtml(name)}! Suas fotos de <strong>${escapeHtml(input.eventTitle)}</strong>
          (${escapeHtml(total)}) estao prontas para download sem marca d'agua.
        </td></tr>
        <tr><td align="center" style="padding:18px 0;">
          <a href="${escapeHtml(orderUrl)}"
             style="display:inline-block;background:#d4af37;color:#0a0a0a;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:700;">
            Baixar fotos
          </a>
        </td></tr>
        <tr><td style="color:#9a9284;font-size:12px;line-height:1.4;">
          E-mail automatico â€” nao responda.<br/>
          <a href="${base}" style="color:#d4af37;">nox-fotografia.com.br</a>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`.trim();

  await getFirestore().collection('mail').add({
    to: [to],
    message: { subject, text, html },
  });
}

function isValidAppointmentDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

function getSaoPauloDate(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const part = (type: string) => parts.find((item) => item.type === type)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function getMinimumAppointmentDate(): string {
  const date = new Date(`${getSaoPauloDate()}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 2);
  return date.toISOString().slice(0, 10);
}

async function enqueueAppointmentEmail(input: {
  to: string;
  subject: string;
  title: string;
  intro?: string;
  details: {
    clientName: string;
    phone: string;
    email: string;
    type: string;
    packageName: string;
    packagePriceCents?: number;
    date: string;
    time: string;
    notes?: string;
  };
}): Promise<void> {
  await getFirestore().collection('mail').add({
    to: [input.to],
    message: {
      subject: input.subject,
      text: [
        input.title,
        '',
        ...(input.intro ? [input.intro, ''] : []),
        `Cliente: ${input.details.clientName}`,
        `Telefone/WhatsApp: ${input.details.phone}`,
        `E-mail: ${input.details.email}`,
        `Data: ${input.details.date}`,
        `Horário: ${input.details.time}`,
        `Tipo de ensaio: ${input.details.type}`,
        `Pacote: Experiência ${input.details.packageName}`,
        `Valor do pacote: ${input.details.packagePriceCents === undefined ? 'A confirmar' : formatPriceBRL(input.details.packagePriceCents)}`,
        ...(input.details.notes ? [`Observações: ${input.details.notes}`] : []),
      ].join('\n'),
      html: `<!DOCTYPE html>
<html lang="pt-BR">
<body style="margin:0;background:#0a0a0a;color:#f5f0e6;font-family:Arial,Helvetica,sans-serif;padding:32px 16px;">
  <table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:auto;background:#141414;border:1px solid #d4af37;border-radius:12px;padding:28px;">
    <tr><td style="color:#d4af37;font-size:22px;padding-bottom:16px;">${escapeHtml(input.title)}</td></tr>
    ${input.intro ? `<tr><td style="font-size:15px;line-height:1.6;padding-bottom:12px;">${escapeHtml(input.intro)}</td></tr>` : ''}
    <tr><td style="font-size:15px;line-height:1.8;">
      <strong>Cliente:</strong> ${escapeHtml(input.details.clientName)}<br/>
      <strong>Telefone/WhatsApp:</strong> ${escapeHtml(input.details.phone)}<br/>
      <strong>E-mail:</strong> ${escapeHtml(input.details.email)}<br/>
      <strong>Data:</strong> ${escapeHtml(input.details.date)}<br/>
      <strong>Horário:</strong> ${escapeHtml(input.details.time)}<br/>
      <strong>Tipo de ensaio:</strong> ${escapeHtml(input.details.type)}<br/>
      <strong>Pacote:</strong> Experiência ${escapeHtml(input.details.packageName)}<br/>
      <strong>Valor do pacote:</strong> ${escapeHtml(input.details.packagePriceCents === undefined ? 'A confirmar' : formatPriceBRL(input.details.packagePriceCents))}
      ${input.details.notes ? `<br/><strong>Observações:</strong> ${escapeHtml(input.details.notes)}` : ''}
    </td></tr>
  </table>
</body>
</html>`,
    },
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function tokensMatch(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
