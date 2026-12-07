export type ServiceCategory = "CEIR" | "UNLOCK_IMEI" | "GSM";

export type Service = {
  id: string;
  category: ServiceCategory;
  name: string;
  description: string;
  icon: string;
  iconColor: string;
  isOnline: boolean;
  pricePerUnit: number;
  normalPrice?: number;
  isResellerPrice?: boolean;
  requiresAgreement: boolean;
  processTime?: string;
  bannerInfo?: string;
  inputLabel: string;
  allowSerialNumber?: boolean;
  submitLabel: string;
  subtitle: string;
};
