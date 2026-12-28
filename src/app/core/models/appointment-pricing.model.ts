export const APPOINTMENT_PRICE_PACKAGES = [
  {
    id: 'eclipse',
    name: 'Eclipse',
    details: [
      'Cobertura de até 4 horas de evento',
      '2 revelações 15x21',
      'Todas as fotos editadas e enviadas digitalmente em alta qualidade',
    ],
  },
  {
    id: 'lunar',
    name: 'Luar',
    details: [
      'Cobertura de até 5 horas',
      '3 revelações 15x21',
      'Todas as fotos editadas e enviadas digitalmente em alta qualidade',
      'Álbum com capa laminada com até 21 fotos',
    ],
  },
  {
    id: 'meteor',
    name: 'Meteoro',
    details: [
      'Cobertura de 6 horas',
      '5 revelações 15x21',
      'Todas as fotos editadas e enviadas digitalmente em alta qualidade',
      'Álbum com capa laminada com até 21 fotos',
      'Ensaio externo pré-evento de 1 hora; combustível pode ser cobrado conforme a distância',
    ],
  },
] as const;

export type AppointmentPricePackageId = (typeof APPOINTMENT_PRICE_PACKAGES)[number]['id'];

export const APPOINTMENT_PAYMENT_OPTIONS = [
  { name: 'PIX', details: '10% de desconto' },
  { name: 'Cartão de crédito', details: 'Em até 3x; juros a consultar' },
  { name: 'Cartão de débito', details: '' },
] as const;

export const APPOINTMENT_CUSTOM_PRODUCTS = [
  { name: 'Caneca personalizada', details: ['R$ 35,00'] },
  {
    name: 'Quebra-cabeça personalizado',
    details: ['15 peças · R$ 25,00', '45 peças · R$ 35,00', '100 peças · R$ 55,00'],
  },
] as const;
