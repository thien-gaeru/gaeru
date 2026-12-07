const { createHash, randomBytes, timingSafeEqual } = require("node:crypto");
const bcrypt = require("bcryptjs");
const { Router } = require("express");
const { rateLimit } = require("express-rate-limit");
const nodemailer = require("nodemailer");
const { z } = require("zod");
const { requireCsrf } = require("./security");
const { withTransaction } = require("./db");
const { isDisposableEmail, isPermanentSendMailError, isValidVietnamMobile, checkCustomerPhoneStatus, checkCustomerRegEmailStatus, deliverRegistrationNotificationEmail, autoLockAccount } = require("./customer-lifecycle");

function buildCustomerResetFingerprint(customer) {
  return createHash("sha256")
    .update(JSON.stringify({
      email: String(customer?.email || "").trim().toLowerCase(),
      phone: String(customer?.phone || "").trim(),
      passwordHash: String(customer?.password_hash || "")
    }))
    .digest("hex");
}

function safeDigestEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.byteLength === bufB.byteLength && timingSafeEqual(bufA, bufB);
}

const DUMMY_PASSWORD_HASH = bcrypt.hashSync(randomBytes(24).toString("hex"), 12);
const registrationSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  phone: z.string().trim().regex(/^\+?[0-9().\-\s]{8,25}$/).transform(normalizePhone),
  password: z.string().min(8).max(200).refine(value => require("./audit-fixes/password-rules").withinBcryptLimit(value), { message: "Password must not exceed 72 UTF-8 bytes." })
});
const loginSchema = z.object({
  identifier: z.string().trim().min(1).max(254).optional(),
  email: z.string().trim().max(254).optional(),
  password: z.string().min(1).max(200)
}).transform(value => ({ identifier: value.identifier ?? value.email ?? '', password: value.password }))
  .refine(value => z.string().email().safeParse(value.identifier).success || /^\+?[0-9().\-\s]{8,25}$/.test(value.identifier), { message: 'Nhập email hoặc số điện thoại hợp lệ.' });

function loginPhoneCandidates(value) {
  const phone = normalizePhone(value);
  const local = /^\+?84[35789]\d{8}$/.test(phone) ? `0${phone.replace(/^\+?84/, '')}` : phone;
  return /^0[35789]\d{8}$/.test(local) ? [local, `+84${local.slice(1)}`, `84${local.slice(1)}`] : [phone];
}
const resetRequestSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  phone: z.string().trim().regex(/^\+?[0-9().\-\s]{8,25}$/).transform(normalizePhone)
});
const resetPasswordSchema = z.object({
  token: z.string().min(32).max(128),
  password: z.string().min(8).max(200).refine(value => require("./audit-fixes/password-rules").withinBcryptLimit(value), { message: "Password must not exceed 72 UTF-8 bytes." })
});
const verificationTokenSchema = z.string().min(32).max(128);

function normalizePhone(phone) {
  const hasInternationalPrefix = phone.trim().startsWith("+");
  const digits = phone.replace(/\D/g, "");
  return hasInternationalPrefix ? `+${digits}` : digits;
}

function createMailer(smtpConfig) {
  if (!smtpConfig) return null;
  return nodemailer.createTransport(require('./smtp-security').smtpOptions(smtpConfig));
}

function createCustomerAuthRouter(pool, { smtpConfig = null, mailer = createMailer(smtpConfig), accountSecurity, isTest = false, config = null } = {}) {
  const router = Router();
  const { sharedStore } = require("./security-hardening");
  const storeConfig = config || { NODE_ENV: isTest ? "test" : process.env.NODE_ENV };
  const authLimit = rateLimit({
    ...sharedStore(pool, storeConfig, "customer-auth"),
    windowMs: 15 * 60 * 1000,
    limit: (isTest || process.env.NODE_ENV === "test") ? 100 : 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Quá nhiều yêu cầu tài khoản. Vui lòng thử lại sau." }
  });
  const resetLimit = rateLimit({
    ...sharedStore(pool, storeConfig, "customer-reset"),
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Quá nhiều yêu cầu khôi phục mật khẩu. Vui lòng thử lại sau." }
  });
  const verificationLimit = rateLimit({
    ...sharedStore(pool, storeConfig, "customer-verify"),
    windowMs: 60 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Quá nhiều yêu cầu xác minh tài khoản. Vui lòng thử lại sau." }
  });

  router.post("/register", authLimit, requireCsrf, async (req, res, next) => {
    try {
      const parsed = registrationSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Vui lòng kiểm tra họ tên, email, số điện thoại và mật khẩu tối thiểu 8 ký tự." });

      const passwordHash = await bcrypt.hash(parsed.data.password, 12);
      const hasPhone = parsed.data.phone && String(parsed.data.phone).trim().length > 0;
      const isInvalidPhone = hasPhone && !isValidVietnamMobile(parsed.data.phone);
      const result = await pool.query(
        `INSERT INTO customers (full_name, email, phone, password_hash, phone_invalid_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, full_name AS "fullName", email, phone, email_verified_at IS NOT NULL AS "emailVerified"`,
        [parsed.data.fullName, parsed.data.email, parsed.data.phone, passwordHash, isInvalidPhone ? new Date() : null]
      );
      const customer = result.rows[0];

      if (mailer && smtpConfig?.publicBaseUrl) {
        let delivery = { sent: false, recipientRejected: false, category: "system_error", errorCode: null, responseCode: null };
        try {
          if (isDisposableEmail(customer.email)) {
            delivery = { sent: false, recipientRejected: true, category: "disposable_email", errorCode: null, responseCode: null };
          } else {
            delivery = await deliverRegistrationNotificationEmail({
              mailer,
              smtpConfig,
              to: customer.email,
              fullName: customer.fullName
            });
          }
        } catch (err) {
          const rejected = isPermanentSendMailError(err);
          delivery = {
            sent: false,
            recipientRejected: rejected,
            category: rejected ? "recipient_rejected" : "system_error",
            errorCode: err?.code ? String(err.code) : null,
            responseCode: Number.isFinite(Number(err?.responseCode)) ? Number(err.responseCode) : null
          };
        }
        // AUTH-MAIL-01: Only start the 12h auto-lock clock for disposable addresses or confirmed
        // permanent recipient rejections; never penalize customers for GAERU/SMTP system outages.
        if (!delivery.sent && delivery.recipientRejected) {
          try {
            await pool.query(
              "UPDATE customers SET reg_email_failed_at = now() WHERE id = $1",
              [customer.id]
            );
            customer.regEmailWarning = true;
            customer.regEmailWarningRemainingHours = 12;
            customer.regEmailWarningExpiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
            customer.regEmailWarningMessage = "Không thể gửi email thông báo đăng ký. Vui lòng kiểm tra hoặc cập nhật lại email trong vòng 12 giờ.";
          } catch (_) {}
        } else if (!delivery.sent && delivery.category === "system_error") {
          try {
            await require("./audit").appendAudit(pool, {
              actor: { username: "system", source: "customer_auth" },
              action: "customer.registration_email.delivery_deferred",
              entityType: "customer",
              entityId: customer.id,
              metadata: {
                category: delivery.category,
                errorCode: delivery.errorCode || null,
                responseCode: delivery.responseCode || null
              }
            });
          } catch (_) {}
          try {
            console.warn(JSON.stringify({
              event: "customer_registration_email_system_error",
              customerId: customer.id,
              errorCode: delivery.errorCode || null,
              responseCode: delivery.responseCode || null
            }));
          } catch (_) {}
        }
      }

      if (isInvalidPhone) {
        customer.phoneWarning = true;
        customer.phoneWarningRemainingHours = 12;
        customer.phoneWarningExpiresAt = new Date(Date.now() + 12 * 60 * 60 * 1000).toISOString();
        customer.phoneWarningMessage = "Số điện thoại chưa đúng định dạng di động Việt Nam. Vui lòng cập nhật trong vòng 12 giờ.";
      }

      startCustomerSession(req, res, next, customer, accountSecurity);
    } catch (error) {
      if (error.code === "23505") return res.status(409).json({ error: "Email này đã có tài khoản. Hãy đăng nhập hoặc khôi phục mật khẩu." });
      next(error);
    }
  });

  router.post("/login", authLimit, requireCsrf, async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Email, số điện thoại hoặc mật khẩu chưa hợp lệ." });

      const isEmail = parsed.data.identifier.includes('@');
      const result = await pool.query(
        `SELECT id, full_name AS "fullName", email, phone, email_verified_at IS NOT NULL AS "emailVerified", active, password_hash, deleted_at AS "deletedAt", phone_invalid_at AS "phoneInvalidAt", lock_reason AS "lockReason", created_at AS "createdAt", reg_email_failed_at AS "regEmailFailedAt", google_id AS "googleId"
         FROM customers WHERE ${isEmail ? 'email = $1' : 'phone = ANY($1::text[])'} LIMIT 2`,
        [isEmail ? parsed.data.identifier.toLowerCase() : loginPhoneCandidates(parsed.data.identifier)]
      );
      // Shared phone numbers must never select an arbitrary customer's account.
      const customer = result.rows.length === 1 ? result.rows[0] : null;
      const passwordMatches = await bcrypt.compare(parsed.data.password, customer?.password_hash || DUMMY_PASSWORD_HASH);
      if (!customer || !passwordMatches || !require("./audit-fixes/password-rules").withinBcryptLimit(parsed.data.password)) return res.status(401).json({ error: "Email/số điện thoại hoặc mật khẩu không đúng. Nếu số điện thoại dùng chung nhiều tài khoản, vui lòng đăng nhập bằng email." });
      if(customer.deletedAt)return res.status(403).json({error:'Vui lòng liên hệ GAERU để khôi phục tài khoản: business@gaeru.com hoặc 082 919 1080.'});
      if (customer.active === false&&!customer.deletedAt) {
        if (customer.lockReason === 'spam_email') {
          return res.status(403).json({ error: "Tài khoản đã bị tự động khóa do địa chỉ email rác không thể gửi mail xác thực. Vui lòng liên hệ GAERU để được hỗ trợ." });
        }
        if (customer.lockReason === 'invalid_phone_timeout') {
          return res.status(403).json({ error: "Tài khoản đã bị tự động khóa do chưa cập nhật số điện thoại hợp lệ trong vòng 12 giờ. Vui lòng liên hệ GAERU để mở khóa." });
        }
        if (customer.lockReason === 'reg_email_failed_timeout') {
          return res.status(403).json({ error: "Tài khoản đã bị tự động khóa do không thể gửi email thông báo đăng ký trong vòng 12 giờ. Vui lòng liên hệ GAERU để mở khóa." });
        }
        return res.status(403).json({ error: "Tài khoản đã bị khóa. Vui lòng liên hệ GAERU để được hỗ trợ." });
      }

      const phoneStatus = checkCustomerPhoneStatus({
        phone: customer.phone,
        phone_invalid_at: customer.phoneInvalidAt,
        created_at: customer.createdAt
      });

      if (phoneStatus.isExpired) {
        try {
          await autoLockAccount(pool, customer.id, 'invalid_phone_timeout');
        } catch (_) {}
        return res.status(403).json({ error: "Tài khoản đã bị tự động khóa do chưa cập nhật số điện thoại hợp lệ trong vòng 12 giờ. Vui lòng liên hệ GAERU để mở khóa." });
      }

      if (phoneStatus.isWarning) {
        customer.phoneWarning = true;
        customer.phoneWarningRemainingHours = phoneStatus.remainingHours;
        customer.phoneWarningExpiresAt = phoneStatus.warningExpiresAt;
        customer.phoneWarningMessage = phoneStatus.warningMessage;
      }

      const regEmailStatus = checkCustomerRegEmailStatus({
        google_id: customer.googleId,
        reg_email_failed_at: customer.regEmailFailedAt
      });

      if (regEmailStatus.isExpired) {
        try {
          await autoLockAccount(pool, customer.id, 'reg_email_failed_timeout');
        } catch (_) {}
        return res.status(403).json({ error: "Tài khoản đã bị tự động khóa do không thể gửi email thông báo đăng ký trong vòng 12 giờ. Vui lòng liên hệ GAERU để mở khóa." });
      }

      if (regEmailStatus.isWarning) {
        customer.regEmailWarning = true;
        customer.regEmailWarningRemainingHours = regEmailStatus.remainingHours;
        customer.regEmailWarningExpiresAt = regEmailStatus.warningExpiresAt;
        customer.regEmailWarningMessage = regEmailStatus.warningMessage;
      }

      const rawPendingLink = req.session?.pendingOAuthLink || null;
      const pendingCreatedAt = Number(rawPendingLink?.createdAt);
      const pendingOAuthLink = rawPendingLink && (!Number.isFinite(pendingCreatedAt) || (Date.now() - pendingCreatedAt <= 15 * 60 * 1000))
        ? rawPendingLink
        : null;
      if (rawPendingLink && !pendingOAuthLink && req.session) {
        delete req.session.pendingOAuthLink;
      }
      if (accountSecurity && await accountSecurity.beginLogin(req, res, "customer:" + customer.id, parsed.data.password, { pendingOAuthLink })) return;
      if (pendingOAuthLink) {
        await require("./audit-fixes/oauth-link-helper").applyPendingOAuthLink(pool, customer, pendingOAuthLink);
        delete req.session.pendingOAuthLink;
      }
      startCustomerSession(req, res, next, customer, accountSecurity);
    } catch (error) {
      if(error.status)return res.status(error.status).json({error:error.message});
      next(error);
    }
  });

  router.get("/me", async (req, res, next) => {
    const customer = req.session?.customer;
    if (!customer) return res.json({ authenticated: false, customer: null });
    try {
      const result = await pool.query(
        `SELECT id, full_name AS "fullName", email, phone,
                email_verified_at IS NOT NULL AS "emailVerified", active, deleted_at AS "deletedAt",
                phone_invalid_at AS "phoneInvalidAt", lock_reason AS "lockReason", created_at AS "createdAt",
                google_id AS "googleId", reg_email_failed_at AS "regEmailFailedAt"
         FROM customers WHERE id = $1`,
        [customer.id]
      );
      const currentCustomer = result.rows[0];
      if (!currentCustomer || currentCustomer.active === false || currentCustomer.deletedAt) {
        delete req.session.customer;
        return res.json({ authenticated: false, customer: null });
      }

      const phoneStatus = checkCustomerPhoneStatus({
        phone: currentCustomer.phone,
        phone_invalid_at: currentCustomer.phoneInvalidAt,
        created_at: currentCustomer.createdAt
      });

      if (phoneStatus.isExpired) {
        try {
          await autoLockAccount(pool, currentCustomer.id, 'invalid_phone_timeout');
        } catch (_) {}
        delete req.session.customer;
        return res.json({
          authenticated: false,
          customer: null,
          error: "Tài khoản đã bị tự động khóa do chưa cập nhật số điện thoại hợp lệ trong vòng 12 giờ."
        });
      }

      if (phoneStatus.isWarning) {
        currentCustomer.phoneWarning = true;
        currentCustomer.phoneWarningRemainingHours = phoneStatus.remainingHours;
        currentCustomer.phoneWarningExpiresAt = phoneStatus.warningExpiresAt;
        currentCustomer.phoneWarningMessage = phoneStatus.warningMessage;
      }

      const regEmailStatus = checkCustomerRegEmailStatus({
        google_id: currentCustomer.googleId,
        reg_email_failed_at: currentCustomer.regEmailFailedAt
      });

      if (regEmailStatus.isExpired) {
        try {
          await autoLockAccount(pool, currentCustomer.id, 'reg_email_failed_timeout');
        } catch (_) {}
        delete req.session.customer;
        return res.json({
          authenticated: false,
          customer: null,
          error: "Tài khoản đã bị tự động khóa do không thể gửi email thông báo đăng ký trong vòng 12 giờ."
        });
      }

      if (regEmailStatus.isWarning) {
        currentCustomer.regEmailWarning = true;
        currentCustomer.regEmailWarningRemainingHours = regEmailStatus.remainingHours;
        currentCustomer.regEmailWarningExpiresAt = regEmailStatus.warningExpiresAt;
        currentCustomer.regEmailWarningMessage = regEmailStatus.warningMessage;
      }

      delete currentCustomer.phoneInvalidAt;
      delete currentCustomer.lockReason;
      delete currentCustomer.createdAt;
      delete currentCustomer.regEmailFailedAt;
      delete currentCustomer.googleId;

      req.session.customer = currentCustomer;
      res.json({ authenticated: true, customer: currentCustomer });
    } catch (error) {
      next(error);
    }
  });

  router.post("/logout", requireCsrf, (req, res, next) => {
    req.session.regenerate((error) => {
      if (error) return next(error);
      req.session.csrfToken = randomBytes(32).toString("hex");
      req.session.save((saveError) => {
        if (saveError) return next(saveError);
        res.json({ authenticated: false, csrfToken: req.session.csrfToken });
      });
    });
  });

  router.post("/password-reset/request", resetLimit, requireCsrf, async (req, res, next) => {
    try {
      const parsed = resetRequestSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Vui lòng nhập email và số điện thoại hợp lệ." });
      if (!mailer || !smtpConfig?.publicBaseUrl) {
        return res.status(503).json({ error: "Chức năng khôi phục mật khẩu chưa được cấu hình dịch vụ email." });
      }

      const customerResult = await pool.query(
        "SELECT id, email FROM customers WHERE email = $1 AND phone = ANY($2::text[]) AND active = true AND deleted_at IS NULL",
        [parsed.data.email, loginPhoneCandidates(parsed.data.phone)]
      );
      const customer = customerResult.rows[0];
      if (!customer) {
        return res.json({ message: "Nếu thông tin khớp với tài khoản, GAERU sẽ gửi hướng dẫn khôi phục đến email đã đăng ký." });
      }

      const token = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const issued = await withTransaction(pool, async (client) => {
        // Canonical lock order (ACC-02 / ACC-03): account_security -> customers -> reset tokens
        const { lockCustomer } = require("./account-retention");
        const lockedCustomer = await lockCustomer(client, customer.id);
        if (!lockedCustomer || !lockedCustomer.active || lockedCustomer.deleted_at) return null;
        // ACC-03: Re-verify canonical contact under lock so concurrent email/phone changes cannot issue a token to stale contact.
        const lockedEmail = String(lockedCustomer.email || "").trim().toLowerCase();
        const phoneCandidates = loginPhoneCandidates(parsed.data.phone);
        if (lockedEmail !== parsed.data.email || !phoneCandidates.includes(String(lockedCustomer.phone || "").trim())) {
          return null;
        }
        const secRow = (await client.query(
          "SELECT version FROM account_security WHERE account_key = $1",
          ["customer:" + lockedCustomer.id]
        )).rows[0];
        const securityVersion = Number(secRow?.version || 1);
        const credentialFingerprint = buildCustomerResetFingerprint(lockedCustomer);
        await client.query(
          `DELETE FROM customer_password_reset_tokens
           WHERE customer_id = $1 AND used_at IS NULL`,
          [lockedCustomer.id]
        );
        await client.query(
          `INSERT INTO customer_password_reset_tokens
             (customer_id, token_hash, expires_at, issued_email, security_version, credential_fingerprint)
           VALUES ($1, $2, now() + interval '30 minutes', $3, $4, $5)`,
          [lockedCustomer.id, tokenHash, lockedEmail, securityVersion, credentialFingerprint]
        );
        return { recipientEmail: lockedCustomer.email };
      });
      if (!issued) {
        return res.json({ message: "Nếu thông tin khớp với tài khoản, GAERU sẽ gửi hướng dẫn khôi phục đến email đã đăng ký." });
      }

      const resetUrl = new URL("/tai-khoan", smtpConfig.publicBaseUrl);
      resetUrl.hash = "password-reset";
      resetUrl.searchParams.set("token", token);
      try {
        await mailer.sendMail({
          from: require("./smtp-delivery").resolveFrom({ smtp: smtpConfig }),
          replyTo: require("./smtp-delivery").resolveReplyTo({ smtp: smtpConfig }),
          to: issued.recipientEmail,
          subject: "Khôi phục mật khẩu tài khoản GAERU",
          text: `GAERU nhận được yêu cầu đặt lại mật khẩu. Mở liên kết dùng một lần trong vòng 30 phút: ${resetUrl.toString()}\n\nNếu bạn không yêu cầu, hãy bỏ qua email này.`,
          html: require("./smtp-delivery").renderGaeruEmailHtml({ config: { smtp: smtpConfig }, heading: "Đặt lại mật khẩu GAERU", badge: "BẢO MẬT TÀI KHOẢN", badgeTone: "blue", preheader: "Liên kết đặt lại mật khẩu tài khoản GAERU (hiệu lực 30 phút).", leadText: "GAERU nhận được yêu cầu thiết lập lại mật khẩu cho tài khoản của bạn. Bấm nút bên dưới để tạo mật khẩu mới an toàn.", htmlBodyText: "", summaryRows: [{ label: "Email tài khoản", value: issued.recipientEmail }, { label: "Hiệu lực liên kết", value: "30 phút · Dùng một lần" }], warningNote: "Nếu bạn không thực hiện yêu cầu này, hãy bỏ qua email — mật khẩu hiện tại của bạn vẫn giữ nguyên và an toàn.", actionUrl: resetUrl.toString(), actionLabel: "Đặt lại mật khẩu mới", showActionFallback: true }),
          messageId: require("./smtp-delivery").buildMessageId("reset", { smtp: smtpConfig })
        });
      } catch (error) {
        await pool.query(
          "DELETE FROM customer_password_reset_tokens WHERE token_hash = $1",
          [tokenHash]
        );
        return next(error);
      }

      res.json({ message: "Nếu thông tin khớp với tài khoản, GAERU sẽ gửi hướng dẫn khôi phục đến email đã đăng ký." });
    } catch (error) {
      next(error);
    }
  });

  router.post("/password-reset/complete", authLimit, requireCsrf, async (req, res, next) => {
    try {
      const parsed = resetPasswordSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: "Liên kết khôi phục hoặc mật khẩu mới chưa hợp lệ." });

      const tokenHash = createHash("sha256").update(parsed.data.token).digest("hex");
      const passwordHash = await bcrypt.hash(parsed.data.password, 12);
      const updated = await withTransaction(pool, async (client) => {
        const tokenOwner = await client.query(
          `SELECT customer_id AS "customerId"
           FROM customer_password_reset_tokens
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
          [tokenHash]
        );
        const customerId = tokenOwner.rows[0]?.customerId;
        if (!customerId) return false;

        // Canonical lock order (ACC-02): account_security -> customers -> token/challenge
        const { lockCustomer } = require("./account-retention");
        const lockedCustomer = await lockCustomer(client, customerId);
        if (!lockedCustomer || !lockedCustomer.active || lockedCustomer.deleted_at) return false;

        const tokenResult = await client.query(
          `SELECT id, customer_id AS "customerId",
                  issued_email AS "issuedEmail",
                  security_version AS "securityVersion",
                  credential_fingerprint AS "credentialFingerprint"
           FROM customer_password_reset_tokens
           WHERE token_hash = $1 AND customer_id = $2 AND used_at IS NULL AND expires_at > now()
           FOR UPDATE`,
          [tokenHash, lockedCustomer.id]
        );
        const resetToken = tokenResult.rows[0];
        if (!resetToken) return false;

        // ACC-03: Fail-closed security binding check under lock (reject legacy unbound or stale-state tokens).
        const secRow = (await client.query(
          "SELECT version FROM account_security WHERE account_key = $1",
          ["customer:" + lockedCustomer.id]
        )).rows[0];
        const currentSecVersion = Number(secRow?.version || 1);
        const currentEmail = String(lockedCustomer.email || "").trim().toLowerCase();
        const currentFingerprint = buildCustomerResetFingerprint(lockedCustomer);
        const bindingValid = Boolean(
          resetToken.issuedEmail &&
          String(resetToken.issuedEmail).trim().toLowerCase() === currentEmail &&
          resetToken.securityVersion !== null &&
          resetToken.securityVersion !== undefined &&
          Number(resetToken.securityVersion) === currentSecVersion &&
          safeDigestEqual(resetToken.credentialFingerprint, currentFingerprint)
        );
        if (!bindingValid) return false;

        const updateResult = await client.query(
          `UPDATE customers SET password_hash = $2, checkout_pending=false, updated_at = now()
           WHERE id = $1 AND active = true AND deleted_at IS NULL`,
          [lockedCustomer.id, passwordHash]
        );
        if (updateResult.rowCount !== 1) return false;
        await client.query("UPDATE customer_account_setup_tokens SET used_at=now() WHERE customer_id=$1 AND used_at IS NULL", [lockedCustomer.id]);
        await client.query(
          "UPDATE customer_password_reset_tokens SET used_at = now() WHERE id = $1",
          [resetToken.id]
        );
        await client.query(
          `UPDATE customer_password_reset_tokens SET used_at = now()
           WHERE customer_id = $1 AND used_at IS NULL`,
          [lockedCustomer.id]
        );
        await client.query("UPDATE security_challenges SET used_at = now() WHERE account_key = $1 AND used_at IS NULL", ["customer:" + lockedCustomer.id]);
        await client.query("UPDATE account_security SET version=version+1,updated_at=now() WHERE account_key=$1", ["customer:" + lockedCustomer.id]);
        await require("./audit").appendAudit(client, {
          actor: { id: lockedCustomer.id, username: lockedCustomer.id, source: "customer" },
          action: "customer.password.reset_completed",
          entityType: "account",
          entityId: "customer:" + lockedCustomer.id
        });
        return true;
      });

      if (!updated) return res.status(400).json({ error: "Liên kết khôi phục đã hết hạn hoặc không còn hợp lệ. Hãy yêu cầu liên kết mới." });
      try { require("./cache").invalidateTags(["account-security"], { immediate: true }); } catch (_) {}
      res.json({ message: "Mật khẩu đã được cập nhật. Hãy đăng nhập bằng mật khẩu mới." });
    } catch (error) {
      next(error);
    }
  });

  router.post("/email-verification/request", verificationLimit, requireCsrf, async (req, res, next) => {
    try {
      const customerSession = req.session?.customer;
      if (!customerSession) return res.status(401).json({ error: "Vui lòng đăng nhập để xác minh tài khoản." });
      if (!mailer || !smtpConfig?.publicBaseUrl) {
        return res.status(503).json({ error: "Chức năng xác minh tài khoản chưa được cấu hình dịch vụ email." });
      }

      if (isDisposableEmail(customerSession.email)) {
        try {
          await autoLockAccount(pool, customerSession.id, 'spam_email');
        } catch (_) {}
        delete req.session.customer;
        return res.status(403).json({ error: "Tài khoản đã bị tự động khóa do địa chỉ email rác không thể gửi mail xác thực. Vui lòng liên hệ GAERU để được hỗ trợ." });
      }

      const token = randomBytes(32).toString("base64url");
      const tokenHash = createHash("sha256").update(token).digest("hex");
      const verifyLookup = await withTransaction(pool, async (client) => {
        const customerResult = await client.query(
          `SELECT id, full_name AS "fullName", email
           FROM customers WHERE id = $1 AND email_verified_at IS NULL AND active = true AND deleted_at IS NULL
           FOR UPDATE`,
          [customerSession.id]
        );
        const row = customerResult.rows[0];
        if (!row) {
          const stateRow = (await client.query(
            `SELECT id, active, deleted_at AS "deletedAt" FROM customers WHERE id = $1`,
            [customerSession.id]
          )).rows[0];
          if (!stateRow || stateRow.active === false || stateRow.deletedAt) return { inactive: true };
          return { alreadyVerified: true };
        }

        await client.query(
          `DELETE FROM customer_email_verification_tokens
           WHERE customer_id = $1 AND used_at IS NULL`,
          [row.id]
        );
        await client.query(
          `INSERT INTO customer_email_verification_tokens (customer_id, token_hash, expires_at)
           VALUES ($1, $2, now() + interval '30 minutes')`,
          [row.id, tokenHash]
        );
        return { customer: row };
      });

      if (verifyLookup?.inactive) {
        delete req.session.customer;
        return res.status(401).json({ error: "Tài khoản không còn hoạt động." });
      }
      if (verifyLookup?.alreadyVerified || !verifyLookup?.customer) {
        return res.json({ verified: true, message: "Email tài khoản này đã được xác minh." });
      }
      const customer = verifyLookup.customer;
      const verificationUrl = new URL("/tai-khoan", smtpConfig.publicBaseUrl);
      verificationUrl.hash = "customer-account";
      verificationUrl.searchParams.set("verify", token);
      try {
        await mailer.sendMail({
          from: require("./smtp-delivery").resolveFrom({ smtp: smtpConfig }),
          replyTo: require("./smtp-delivery").resolveReplyTo({ smtp: smtpConfig }),
          to: customer.email,
          subject: "Xác minh tài khoản GAERU",
          text: `Xin chào ${customer.fullName}, hãy mở liên kết sau để xác minh email tài khoản GAERU. Liên kết chỉ dùng một lần và có hiệu lực trong 30 phút: ${verificationUrl.toString()}\n\nNếu bạn không yêu cầu xác minh, hãy bỏ qua email này.`,
          html: require("./smtp-delivery").renderGaeruEmailHtml({ config: { smtp: smtpConfig }, heading: "Xác minh email tài khoản GAERU", badge: "XÁC MINH EMAIL", badgeTone: "green", preheader: "Xác minh địa chỉ email để hoàn thiện bảo mật tài khoản GAERU.", leadText: `Xin chào ${customer.fullName}, hãy hoàn tất xác minh địa chỉ email để bảo vệ tài khoản và nhận thông báo đơn hàng, bảo hành từ GAERU.`, htmlBodyText: "", summaryRows: [{ label: "Chủ tài khoản", value: customer.fullName }, { label: "Email cần xác minh", value: customer.email }, { label: "Hiệu lực liên kết", value: "30 phút · Dùng một lần" }], warningNote: "Nếu bạn không tạo tài khoản hoặc không yêu cầu xác minh, vui lòng bỏ qua email này.", actionUrl: verificationUrl.toString(), actionLabel: "Xác minh email ngay", showActionFallback: true }),
          messageId: require("./smtp-delivery").buildMessageId("verify", { smtp: smtpConfig })
        });
      } catch (error) {
        await pool.query(
          "DELETE FROM customer_email_verification_tokens WHERE token_hash = $1",
          [tokenHash]
        );
        if (error.code === 'EAUTH' || error.responseCode === 535) {
          return res.status(503).json({ error: 'Chưa gửi được email xác minh do dịch vụ email từ chối xác thực. Vui lòng liên hệ GAERU để kiểm tra cấu hình gửi thư.' });
        }
        if (isPermanentSendMailError(error)) {
          try {
            await autoLockAccount(pool, customer.id, 'spam_email');
          } catch (_) {}
          delete req.session.customer;
          return res.status(403).json({ error: "Địa chỉ email không thể nhận thư xác thực. Tài khoản đã bị tự động khóa do nghi ngờ email rác. Vui lòng liên hệ GAERU." });
        }
        return next(error);
      }

      res.json({ message: "Đã gửi liên kết xác minh đến email tài khoản của bạn. Liên kết có hiệu lực trong 30 phút." });
    } catch (error) {
      next(error);
    }
  });

  router.post("/email-verification/complete", verificationLimit, requireCsrf, async (req, res, next) => {
    try {
      const parsed = verificationTokenSchema.safeParse(req.body?.token);
      if (!parsed.success) return res.status(400).json({ error: "Liên kết xác minh chưa hợp lệ." });
      const tokenHash = createHash("sha256").update(parsed.data).digest("hex");
      const customer = await withTransaction(pool, async (client) => {
        const tokenOwner = await client.query(
          `SELECT customer_id AS "customerId"
           FROM customer_email_verification_tokens
           WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
          [tokenHash]
        );
        const customerId = tokenOwner.rows[0]?.customerId;
        if (!customerId) return null;

        const { lockCustomer } = require("./account-retention");
        const lockedCustomer = await lockCustomer(client, customerId);
        if (!lockedCustomer || !lockedCustomer.active || lockedCustomer.deleted_at) return null;
        const tokenResult = await client.query(
          `SELECT id FROM customer_email_verification_tokens
           WHERE token_hash = $1 AND customer_id = $2
             AND used_at IS NULL AND expires_at > now()
           FOR UPDATE`,
          [tokenHash, lockedCustomer.id]
        );
        const verificationToken = tokenResult.rows[0];
        if (!verificationToken) return null;

        const updated = await client.query(
          `UPDATE customers SET email_verified_at = COALESCE(email_verified_at, now()), reg_email_failed_at = NULL, lock_reason = (CASE WHEN lock_reason = 'reg_email_failed_timeout' THEN NULL ELSE lock_reason END), updated_at = now()
           WHERE id = $1 AND active = true AND deleted_at IS NULL
           RETURNING id, full_name AS "fullName", email, phone,
                     email_verified_at IS NOT NULL AS "emailVerified"`,
          [customerId]
        );
        if (updated.rowCount !== 1) return null;
        await client.query(
          `UPDATE customer_email_verification_tokens SET used_at = now()
           WHERE customer_id = $1 AND used_at IS NULL`,
          [customerId]
        );
        return updated.rows[0];
      });

      if (!customer) return res.status(400).json({ error: "Liên kết xác minh đã hết hạn hoặc không còn hợp lệ. Hãy yêu cầu gửi liên kết mới." });
      if (req.session?.customer?.id === customer.id) req.session.customer = customer;
      res.json({ verified: true, message: "Email tài khoản GAERU đã được xác minh." });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function startCustomerSession(req, res, next, customer, accountSecurity, { redirectUrl } = {}) {
  const shoppingChatOwner = req.session?.shoppingChatOwner || null;
  req.session.regenerate(async(error) => {
    if (error) return next(error);
    if (shoppingChatOwner) req.session.shoppingChatOwner = shoppingChatOwner;
    const sessionCustomer = {
      id: customer.id,
      fullName: customer.fullName,
      email: customer.email,
      phone: customer.phone,
      emailVerified: Boolean(customer.emailVerified)
    };
    if (customer.phoneWarning) {
      sessionCustomer.phoneWarning = true;
      sessionCustomer.phoneWarningRemainingHours = customer.phoneWarningRemainingHours || null;
      sessionCustomer.phoneWarningExpiresAt = customer.phoneWarningExpiresAt || null;
      sessionCustomer.phoneWarningMessage = customer.phoneWarningMessage || null;
    }
    if (customer.regEmailWarning) {
      sessionCustomer.regEmailWarning = true;
      sessionCustomer.regEmailWarningRemainingHours = customer.regEmailWarningRemainingHours || null;
      sessionCustomer.regEmailWarningExpiresAt = customer.regEmailWarningExpiresAt || null;
      sessionCustomer.regEmailWarningMessage = customer.regEmailWarningMessage || null;
    }
    req.session.customer = sessionCustomer;
    if(accountSecurity){try{await accountSecurity.stamp(req,"customer:"+customer.id);}catch(e){return next(e);}}
    req.session.csrfToken = randomBytes(32).toString("hex");
    req.session.save((saveError) => {
      if (saveError) return next(saveError);
      if (redirectUrl) { return res.redirect(302, redirectUrl); }
      res.json({ customer: req.session.customer, csrfToken: req.session.csrfToken });
    });
  });
}

module.exports = { createCustomerAuthRouter, normalizePhone, startCustomerSession, buildCustomerResetFingerprint };
