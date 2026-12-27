import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/in_app_purchase_android.dart';

import '../edition.dart';
import '../models/pass_status.dart';
import 'mobile_api.dart';

/// Google Play product of the 1-month pass (a prepaid, non-renewing plan).
const passProductId = 'pass_30_days';
const passBasePlanId = 'prepaid-30-days';

/// Shown in the app. The server enforces the real limits.
const freeDailyCodes = 2;
const passDailyCodes = 20;
const passWhatsAppNumbers = 2;

/// The pass as Google Play sells it.
class PassOffer {
  const PassOffer({required this.price, this.raw});

  /// Localized price, for example "₹190.00".
  final String price;
  final Object? raw;
}

enum PassPurchaseState { pending, purchased, restored, canceled, error }

class PassPurchase {
  const PassPurchase({
    required this.token,
    required this.state,
    this.error,
    this.raw,
  });

  /// Google Play purchase token (sent to the StatusDrop server to check).
  final String token;
  final PassPurchaseState state;
  final String? error;
  final Object? raw;
}

/// Google Play billing, behind an interface so tests can replace it.
abstract class PassBilling {
  Stream<List<PassPurchase>> get purchases;
  Future<bool> isAvailable();
  Future<PassOffer?> loadOffer();

  /// Asks Play for passes the Google account already owns.
  Future<void> restore();

  /// Opens Play's payment sheet. False if it could not open.
  Future<bool> buy(PassOffer offer);

  /// Tells Play the purchase was handled.
  Future<void> finish(PassPurchase purchase);
}

class GooglePlayPassBilling implements PassBilling {
  InAppPurchase get _iap => InAppPurchase.instance;

  @override
  Stream<List<PassPurchase>> get purchases => _iap.purchaseStream.map(
    (list) => [
      for (final p in list)
        if (p.productID == passProductId)
          PassPurchase(
            token: p.verificationData.serverVerificationData,
            state: switch (p.status) {
              PurchaseStatus.pending => PassPurchaseState.pending,
              PurchaseStatus.purchased => PassPurchaseState.purchased,
              PurchaseStatus.restored => PassPurchaseState.restored,
              PurchaseStatus.canceled => PassPurchaseState.canceled,
              PurchaseStatus.error => PassPurchaseState.error,
            },
            error: p.error?.message,
            raw: p,
          ),
    ],
  );

  @override
  Future<bool> isAvailable() => _iap.isAvailable();

  @override
  Future<PassOffer?> loadOffer() async {
    final response = await _iap.queryProductDetails({passProductId});
    for (final details
        in response.productDetails.whereType<GooglePlayProductDetails>()) {
      final index = details.subscriptionIndex;
      final offers = details.productDetails.subscriptionOfferDetails;
      if (details.id != passProductId || index == null || offers == null) {
        continue;
      }
      // The base plan itself, not a special offer on it.
      if (offers[index].basePlanId == passBasePlanId &&
          offers[index].offerId == null) {
        return PassOffer(price: details.price, raw: details);
      }
    }
    return null;
  }

  @override
  Future<void> restore() => _iap.restorePurchases();

  @override
  Future<bool> buy(PassOffer offer) {
    final details = offer.raw as GooglePlayProductDetails;
    return _iap.buyNonConsumable(
      purchaseParam: GooglePlayPurchaseParam(
        productDetails: details,
        offerToken: details.offerToken,
      ),
    );
  }

  @override
  Future<void> finish(PassPurchase purchase) async {
    final raw = purchase.raw;
    if (raw is PurchaseDetails && raw.pendingCompletePurchase) {
      await _iap.completePurchase(raw);
    }
  }
}

/// The user's pass: what Play sells, what the account owns, and what the
/// StatusDrop server confirmed. Google Play build only.
class PassService extends ChangeNotifier {
  PassService({required MobileApi api, PassBilling? billing})
    : _api = api,
      _billing = billing ?? GooglePlayPassBilling();

  final MobileApi _api;
  final PassBilling _billing;
  StreamSubscription<List<PassPurchase>>? _subscription;
  bool _started = false;

  /// False when Google Play billing can't be used on this phone.
  bool available = false;
  PassOffer? offer;
  PassStatus? status;
  String? _token;
  bool buying = false;
  bool checking = false;

  /// The last problem worth showing the user, if any.
  String? message;

  /// Active as the server last said, and not past its end date since.
  bool get active {
    final current = status;
    if (current == null || !current.active) return false;
    final ends = current.expiresAt;
    return ends == null || ends.isAfter(DateTime.now());
  }

  bool get pending => status?.pending ?? false;

  /// Sent with each upload. The server checks it with Google itself.
  String? get passToken => _token;

  /// The activation code on screen, if any. A pass bought or restored while
  /// it shows covers that code too (see [PassStatus.coveredCode]).
  String? currentCode;

  Future<void> start() async {
    if (_started || Edition.current.hasSelfHost) return;
    _started = true;
    try {
      available = await _billing.isAvailable();
      if (available) {
        _subscription = _billing.purchases.listen(
          (list) => unawaited(_onPurchases(list)),
          onError: (_) {},
        );
        await _billing.restore();
        offer = await _billing.loadOffer();
      }
    } catch (_) {
      available = false;
    }
    notifyListeners();
  }

  /// Buys the pass, or extends an active one by another month (a top-up).
  Future<void> buy() async {
    final offer = this.offer;
    if (offer == null || buying) return;
    buying = true;
    message = null;
    notifyListeners();
    try {
      if (!await _billing.buy(offer)) {
        message = 'Google Play could not open the payment. Try again.';
      }
    } catch (_) {
      message = 'Google Play could not open the payment. Try again.';
    } finally {
      buying = false;
      notifyListeners();
    }
  }

  /// The server's count after a code was made with the pass.
  void noteUsage(PassStatus? usage) {
    final current = status;
    if (usage == null || current == null) return;
    status = current.copyWith(
      leftToday: usage.leftToday,
      expiresAt: usage.expiresAt,
    );
    notifyListeners();
  }

  /// Asks the server again (for example after the app comes back).
  Future<void> refresh() async {
    final token = _token;
    if (token == null || checking || buying) return;
    await _confirm(token, null);
  }

  Future<void> _onPurchases(List<PassPurchase> list) async {
    for (final purchase in list) {
      switch (purchase.state) {
        case PassPurchaseState.pending:
          status = const PassStatus(active: false, pending: true);
          message = null;
        case PassPurchaseState.purchased:
        case PassPurchaseState.restored:
          _token = purchase.token;
          await _confirm(purchase.token, purchase);
        case PassPurchaseState.error:
          message = purchase.error?.isNotEmpty == true
              ? 'The payment did not go through: ${purchase.error}'
              : 'The payment did not go through.';
        case PassPurchaseState.canceled:
          break;
      }
    }
    notifyListeners();
  }

  Future<void> _confirm(String token, PassPurchase? purchase) async {
    checking = true;
    notifyListeners();
    try {
      final confirmed = await _api.checkPass(
        token,
        activationCode: currentCode,
      );
      status = confirmed;
      message = confirmed.active || confirmed.pending
          ? null
          : 'This pass has ended. You can buy a new one.';
      // The server already acknowledged it with Google; this tells the
      // billing library too.
      if (purchase != null && (confirmed.active || confirmed.pending)) {
        await _billing.finish(purchase);
      }
    } on MobileApiException catch (error) {
      message = error.message;
    } catch (_) {
      message = 'Could not check your pass. Check your internet connection.';
    } finally {
      checking = false;
      notifyListeners();
    }
  }

  @override
  void dispose() {
    _subscription?.cancel();
    super.dispose();
  }
}
