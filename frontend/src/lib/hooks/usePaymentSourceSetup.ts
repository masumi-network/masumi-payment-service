import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { toast } from 'react-toastify';
import { z } from 'zod';
import { useAppContext } from '@/lib/contexts/AppContext';
import { postPaymentSourceExtended } from '@/lib/api/generated';
import { handleApiCall } from '@/lib/utils';
import { extractApiErrorMessage } from '@/lib/api-error';
import { DEFAULT_ADMIN_WALLETS } from '@/lib/constants/defaultWallets';
import { DEFAULT_PAYMENT_SOURCE_TYPE } from '@/lib/payment-source-type';
import type { SetupWallet } from '@/components/setup/setup-helpers';
import { invalidateTransactionReportFacets } from '@/lib/queries/transaction-report-cache';

export const paymentSourceSchema = z.object({
  rpcProviderApiKey: z.string().trim().min(1, 'Enter a provider key or network marker'),
  requiredAdminSignatures: z.number().int().min(1).max(3),
});

export type PaymentSourceFormValues = z.infer<typeof paymentSourceSchema>;

// The API checks the contract history through the configured provider before
// creating the source. Never send source credentials to a provider from the browser.
export function usePaymentSourceSetup() {
  const { apiClient, network } = useAppContext();
  const queryClient = useQueryClient();
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string>('');

  const adminWallets = DEFAULT_ADMIN_WALLETS[network];

  const createPaymentSource = async (
    data: PaymentSourceFormValues,
    buyingWallet: SetupWallet | null,
    sellingWallet: SetupWallet | null,
    onSuccess: () => void,
  ) => {
    if (!buyingWallet || !sellingWallet) {
      setError('Buying and selling wallets are required');
      return;
    }

    setIsLoading(true);
    setError('');

    await handleApiCall(
      () =>
        postPaymentSourceExtended({
          client: apiClient,
          body: {
            network: network,
            paymentSourceType: DEFAULT_PAYMENT_SOURCE_TYPE,
            PaymentSourceConfig: {
              rpcProviderApiKey: data.rpcProviderApiKey,
              rpcProvider: 'Blockfrost',
            },
            feeRatePermille: 0,
            AdminWallets: adminWallets.map((w) => ({
              walletAddress: w.walletAddress,
            })),
            requiredAdminSignatures: data.requiredAdminSignatures,
            PurchasingWallets: [
              {
                walletMnemonic: buyingWallet.mnemonic,
                collectionAddress: null,
                note: 'Setup Buying Wallet',
              },
            ],
            SellingWallets: [
              {
                walletMnemonic: sellingWallet.mnemonic,
                collectionAddress: null,
                note: 'Setup Selling Wallet',
              },
            ],
          },
        }),
      {
        onSuccess: () => {
          void invalidateTransactionReportFacets(queryClient);
          toast.success('V2 payment source created successfully');
          onSuccess();
        },
        onError: (error: unknown) => {
          const msg = extractApiErrorMessage(error, 'Failed to create payment source');
          setError(msg);
          toast.error(msg);
        },
        onFinally: () => {
          setIsLoading(false);
        },
        errorMessage: 'Failed to create payment source',
      },
    );
  };

  return { isLoading, error, adminWallets, createPaymentSource };
}
