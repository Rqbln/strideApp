package dev.stride.hud

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context

/**
 * Device admin with one policy, force-lock, so a sleeping STRIDE can turn the
 * panel off at once.
 *
 * Letting Android's own timeout do it first dims the backlight to 5 % for a few
 * seconds, and this panel buzzes at low brightness. `lockNow()` skips the dim.
 * The console has no lock screen, so it only turns the screen off.
 *
 * Inactive until granted over adb (`dpm set-active-admin dev.stride.hud/.ScreenAdmin`);
 * without it, sleep falls back to the system timeout. Undo:
 * `dpm remove-active-admin dev.stride.hud/.ScreenAdmin` (needed before an uninstall).
 */
class ScreenAdmin : DeviceAdminReceiver() {
    companion object {
        fun component(ctx: Context) = ComponentName(ctx, ScreenAdmin::class.java)

        /** Turn the panel off now. False if the admin is not granted. */
        fun screenOff(ctx: Context): Boolean {
            val dpm = ctx.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
            if (!dpm.isAdminActive(component(ctx))) return false
            return try { dpm.lockNow(); true } catch (e: SecurityException) { false }
        }
    }
}
