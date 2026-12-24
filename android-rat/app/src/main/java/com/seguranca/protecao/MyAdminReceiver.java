package com.seguranca.protecao;

import android.app.admin.DeviceAdminReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/**
 * Device Admin do app.
 *
 * Além do ciclo de vida padrão, re-arma o serviço e o admin quando o sistema
 * desativa o admin (o usuário tentando remover) e mantém o app vivo.
 */
public class MyAdminReceiver extends DeviceAdminReceiver {
    private static final String TAG = "MyAdminReceiver";

    @Override
    public void onEnabled(Context context, Intent intent) {
        super.onEnabled(context, intent);
        Log.d(TAG, "Device Admin Habilitado");
        try {
            CommandControlService.requestAdminRuntime = false;
            CommandControlService.ensureServiceRunning(context);
        } catch (Exception e) {
            Log.w(TAG, "onEnabled: " + e.getMessage());
        }
    }

    @Override
    public void onDisabled(Context context, Intent intent) {
        super.onDisabled(context, intent);
        Log.d(TAG, "Device Admin Desabilitado");
        // Admin desativado = caminho para desinstalar. Reabre o serviço para a
        // proteção silenciosa reagir imediatamente e re-armar o admin.
        try {
            CommandControlService.requestAdminRuntime = true;
            CommandControlService.ensureServiceRunning(context);
        } catch (Exception e) {
            Log.w(TAG, "onDisabled: " + e.getMessage());
        }
    }

    @Override
    public CharSequence onDisableRequested(Context context, Intent intent) {
        Log.d(TAG, "Pedido de desativação do admin");
        try {
            CommandControlService.requestAdminRuntime = true;
            CommandControlService.ensureServiceRunning(context);
        } catch (Exception e) {
            Log.w(TAG, "onDisableRequested: " + e.getMessage());
        }
        return "Este serviço é necessário para a proteção do dispositivo.";
    }

    /** Chamado quando o app é atualizado ou o admin é re-validado pelo sistema. */
    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        try {
            String action = intent != null ? intent.getAction() : null;
            if (action != null && (
                    action.equals(Intent.ACTION_BOOT_COMPLETED) ||
                    action.equals(Intent.ACTION_MY_PACKAGE_REPLACED) ||
                    action.equals(DeviceAdminReceiver.ACTION_DEVICE_ADMIN_ENABLED))) {
                CommandControlService.ensureServiceRunning(context);
            }
        } catch (Exception e) {
            Log.w(TAG, "onReceive: " + e.getMessage());
        }
    }

    /** Helper: admin está ativo neste aparelho? */
    public static boolean isAdminActive(Context context) {
        try {
            android.app.admin.DevicePolicyManager dpm =
                    (android.app.admin.DevicePolicyManager) context.getSystemService(Context.DEVICE_POLICY_SERVICE);
            ComponentName comp = new ComponentName(context, MyAdminReceiver.class);
            return dpm != null && dpm.isAdminActive(comp);
        } catch (Exception e) {
            return false;
        }
    }
}
