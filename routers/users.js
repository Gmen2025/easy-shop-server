const express = require("express");
const router = require("express").Router();
const bcrypt = require("bcryptjs");
const authSecurity = require("../helpers/auth-security");
const { router: authRouter, wrap: authWrap } = require("./auth");
const crypto = require("crypto");
const { getFrontendBaseUrl, sendMailSafe } = require("../helpers/mailer");
const { sendPushToUser } = require("../helpers/push-notify");
const { deleteAccount } = require("../helpers/account-deletion");
const accountManagement = require("../helpers/account-management");
const mongoose = require("mongoose");

const getUserModel = (req) => req.dbModels.User;
router.use("/auth", authRouter);
router.use(["/login", "/driver-login", "/store-owner-login"], async (req, res, next) => {
  try {
    await authSecurity.rateLimit(req, `password-ip:${req.ip}`, 60);
    await authSecurity.rateLimit(req, `password-email:${String(req.body?.email || "").trim().toLowerCase()}`, 20);
    next();
  } catch (error) {
    res.status(error.status || 500).json({ message: error.status ? error.message : "Unable to sign in", code: error.code });
  }
});

const getCompanyStoreRole = async (req, user) => {
  const [companyStore, linkedStore] = await Promise.all([
    req.dbModels.Store.findOne({
    owner: user._id, isCompanyOwned: true,
    }).select("isCompanyOwned approvalStatus"),
    req.dbModels.Store.findOne({ owner: user._id, approvalStatus: "approved" }).select("approvalStatus"),
  ]);
  return {
    isCompanyOwnedStore: Boolean(companyStore),
    isStoreOwner: Boolean(user.isStoreOwner || linkedStore || companyStore),
    storeOwnerApprovalStatus: companyStore?.approvalStatus || linkedStore?.approvalStatus || user.storeOwnerApprovalStatus || null,
  };
};

const getBackendBaseUrl = (req) => {
  const protocol = req.protocol || "http";
  const host = req.get("host");
  return (process.env.BACKEND_URL || `${protocol}://${host}`).replace(/\/$/, "");
};

const isObjectIdLike = (value) => typeof value === "string" && /^[a-fA-F0-9]{24}$/.test(value);

const getApiBase = () => (process.env.API_URL || "/api/v1").trim();

const buildVerificationUrl = (req, token, email) => {
  const baseUrl = getBackendBaseUrl(req);
  const dbQuery = req.dbName ? `&db=${encodeURIComponent(req.dbName)}` : "";
  return `${baseUrl}${getApiBase()}/users/verify-email?token=${token}&email=${encodeURIComponent(email)}${dbQuery}`;
};

/**
 * @swagger
 * /api/v1/users:
 *   get:
 *     summary: Get all users
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: List of all users (without password hashes)
 *       500:
 *         description: Server error
 */
router.get(`/`, async (req, res) => {
  const userList = await getUserModel(req).find().select("-passwordHash");

  if (!userList) {
    res.status(500).json({ success: false });
  }

  res.send(userList);
});

router.post(`/`, async (req, res) => {
  const User = getUserModel(req);
  const user = new User({
    name: req.body.name,
    email: req.body.email,
    passwordHash: bcrypt.hashSync(req.body.password, 10),
    phone: req.body.phone,
    isAdmin: req.body.isAdmin,
    street: req.body.street,
    apartment: req.body.apartment,
    zip: req.body.zip,
    city: req.body.city,
    country: req.body.country,
  });

  const use = await user.save();

  if (!use) {
    return res.status(404).send("the user cannot be created!");
  }

  res.send(use);
});

/**
 * @swagger
 * /api/v1/users/login:
 *   post:
 *     summary: User login
 *     tags: [Users]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *               - password
 *             properties:
 *               email:
 *                 type: string
 *                 example: user@example.com
 *               password:
 *                 type: string
 *                 example: password123
 *     responses:
 *       200:
 *         description: Login successful, returns JWT token
 *       400:
 *         description: Invalid credentials or email not verified
 */
// Modified login to check email verification
router.post("/login", authWrap(async (req, res) => {
  const user = await getUserModel(req).findOne({ email: req.body.email });

  if (!user) {
    return res.status(400).send("The user not found");
  }

  if (!user.isEmailVerified) {
    return res.status(400).send("Please verify your email before logging in");
  }

  if (typeof req.body.password === "string" && user.passwordHash && bcrypt.compareSync(req.body.password, user.passwordHash)) {
    return res.json(await authSecurity.login(req, user));
  } else {
    return res.status(400).send("password is wrong");
  }
}));

router.post("/driver-login", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = req.body?.password;
    const User = getUserModel(req);
    const user = await User.findOne({ email });

    if (!user || typeof password !== "string" || !user.passwordHash || !bcrypt.compareSync(password, user.passwordHash)) {
      return res.status(400).json({ success: false, message: "Invalid email or password" });
    }

    if (!user.isEmailVerified) {
      return res.status(400).json({ success: false, message: "Please verify your email before logging in" });
    }

    const { Driver } = req.dbModels;
    const driver = await Driver.findOne({ user: user._id });
    if (!user.isDriver || !driver) {
      return res.status(403).json({ success: false, message: "This account is not registered as a driver." });
    }

    if (driver.approvalStatus !== "approved") {
      return res.status(403).json({ success: false, message: driver.approvalStatus === "denied" ? "Driver access has been denied." : "Your driver application is pending admin approval." });
    }

    return res.status(200).json(await authSecurity.login(req, user, "driver"));
  } catch (error) {
    console.error("Driver login error:", error);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to sign in to the driver app right now.", code: error.code });
  }
});

router.post("/store-owner-login", async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = req.body?.password;
    const User = getUserModel(req);
    const user = await User.findOne({ email });
    if (!user || typeof password !== "string" || !user.passwordHash || !bcrypt.compareSync(password, user.passwordHash)) {
      return res.status(400).json({ success: false, message: "Invalid email or password" });
    }

    const { Store } = req.dbModels;
    const store = await Store.findOne({ owner: user._id });
    if (!store) return res.status(403).json({ success: false, message: "This account is not registered as a store owner." });
    if (store.approvalStatus !== "approved") {
      return res.status(403).json({ success: false, message: store.approvalStatus === "denied" ? "Store owner access has been denied." : "Your store application is pending admin approval." });
    }

    return res.json(await authSecurity.login(req, user, "store"));
  } catch (error) {
    console.error("Store owner login error:", error);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : "Unable to sign in to the store app right now.", code: error.code });
  }
});

// router.post(`/register`, async(req, res) => {
//     const user = new User({
//         name: req.body.name,
//         email: req.body.email,
//         passwordHash: bcrypt.hashSync(req.body.password, 10),
//         phone: req.body.phone,
//         isAdmin: req.body.isAdmin,
//         street: req.body.street,
//         apartment: req.body.apartment,
//         zip: req.body.zip,
//         city: req.body.city,
//         country: req.body.country
//     })

//     const use = await user.save();

//     if(!use){
//         return res.status(404).send('the user cannot be created!');
//     }

//    //console.log(use);
//     return res.send(use);

// })

/**
 * @swagger
 * /api/v1/users/register:
 *   post:
 *     summary: Register a new user
 *     tags: [Users]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - name
 *               - email
 *               - password
 *               - phone
 *             properties:
 *               name:
 *                 type: string
 *                 example: John Doe
 *               email:
 *                 type: string
 *                 example: john@example.com
 *               password:
 *                 type: string
 *                 example: password123
 *               phone:
 *                 type: string
 *                 example: "+1234567890"
 *               street:
 *                 type: string
 *               apartment:
 *                 type: string
 *               city:
 *                 type: string
 *               zip:
 *                 type: string
 *               country:
 *                 type: string
 *     responses:
 *       201:
 *         description: User registered successfully, verification email sent
 *       400:
 *         description: Email already exists or invalid data
 */
router.post(`/register`, async (req, res) => {
  try {
    console.log("Registration request body:", req.body); // Debug log

    const { name, email, password, phone } = req.body;

    // Validate required fields
    if (!name || !email || !password || !phone) {
      return res.status(400).json({
        success: false,
        message: "name, email, password, and phone are required",
      });
    }

    // Check if user already exists
    const existingUser = await getUserModel(req).findOne({ email });
    if (existingUser) {
      return res.status(400).json({
        success: false,
        message: "User with this email already exists",
      });
    }

    // Generate verification token
    const verificationToken = crypto.randomBytes(32).toString("hex");

    const User = getUserModel(req);
    const user = new User({
      name,
      email,
      passwordHash: bcrypt.hashSync(password, 10),
      phone,
      isAdmin: req.body.isAdmin || false,
      street: req.body.street,
      apartment: req.body.apartment,
      zip: req.body.zip,
      city: req.body.city,
      country: req.body.country,
      emailVerificationToken: verificationToken,
      isEmailVerified: false,
    });

    const savedUser = await user.save();

    const verificationUrl = buildVerificationUrl(req, verificationToken, email);

    const mailOptions = {
      to: email,
      subject: "Email Verification",
      html: `
        <h1>Email Verification</h1>
        <p>Please click the link below to verify your email address:</p>
        <a href="${verificationUrl}">Verify Email</a>
        <p>If you didn't create an account, please ignore this email.</p>
      `,
    };

    try {
      const emailResult = await sendMailSafe(mailOptions, "user_register_verification");
      if (emailResult.ok) {
        console.log("Verification email sent successfully");
      } else if (emailResult.skipped) {
        console.warn("[Register] Verification email skipped:", emailResult.reason);
      } else {
        console.error("[Register] Verification email failed:", emailResult.error?.message);
      }
    } catch (emailError) {
      console.error("Error sending email:", emailError);
      // Don't fail registration if email fails
    }

    // Remove sensitive data before sending response
    const userResponse = {
      _id: savedUser._id,
      name: savedUser.name,
      email: savedUser.email,
      phone: savedUser.phone,
      isAdmin: savedUser.isAdmin,
      isEmailVerified: savedUser.isEmailVerified,
    };

    res.status(201).json({
      success: true,
      message:
        "User registered successfully. Please check your email to verify your account.",
      user: userResponse,
    });
  } catch (error) {
    console.error("Registration error:", error);
    res.status(400).json({
      success: false,
      message: error.message,
    });
  }
});

/**
 * @swagger
 * /api/v1/users/get/count:
 *   get:
 *     summary: Get total user count
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: User count retrieved
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 userCount:
 *                   type: number
 *       500:
 *         description: Failed to retrieve count
 */
//Count the number of Users
router.get(`/get/count`, async (req, res) => {
  const userCount = await getUserModel(req).countDocuments({});

  if (userCount === 0) {
    return res.status(500).json({ success: false });
  }

  return res.send({
    userCount: userCount,
  });
});

/**
 * @swagger
 * /api/v1/users/resend-verification:
 *   post:
 *     summary: Resend email verification link
 *     tags: [Users]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *     responses:
 *       200:
 *         description: Verification email sent successfully
 *       400:
 *         description: Invalid email or user not found
 *       500:
 *         description: Failed to send email
 */
// POST /users/resend-verification - Resend verification email
router.post("/resend-verification", async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const user = await getUserModel(req).findOne({ email });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (user.isEmailVerified) {
      return res.status(400).json({
        success: false,
        message: "Email is already verified",
      });
    }

    // Generate new verification token
    const verificationToken = crypto.randomBytes(32).toString("hex");
    user.emailVerificationToken = verificationToken;
    await user.save();

    // Send verification email
    const verificationUrl = buildVerificationUrl(req, verificationToken, email);

    const mailOptions = {
      to: email,
      subject: "Email Verification - Resend",
      html: `
        <h1>Email Verification</h1>
        <p>Please click the link below to verify your email address:</p>
        <a href="${verificationUrl}">Verify Email</a>
        <p>If you didn't request this, please ignore this email.</p>
      `,
    };

    const emailResult = await sendMailSafe(mailOptions, "user_resend_verification");
    if (!emailResult.ok && !emailResult.skipped) {
      throw emailResult.error;
    }

    if (emailResult.ok) {
      console.log("[Resend-Verification] Email sent to:", email);
    } else if (emailResult.skipped) {
      console.warn("[Resend-Verification] Email skipped:", emailResult.reason);
    }

    res.json({
      success: true,
      message: "Verification email sent successfully",
    });
  } catch (err) {
    console.error("Resend verification error:", err);
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
});

// GET /users/verify-email - Verify email with token
// router.get("/verify-email", async (req, res) => {
//   const { token, email } = req.query;

//   if (!token) {
//     return res.status(400).json({
//       success: false,
//       message: "Verification token is required"
//     });
//   }

//   try {
//     const user = await User.findOne({ emailVerificationToken: token });

//      if (!user) {
//       return res.status(400).json({
//         success: false,
//         message: "Invalid or expired verification token"
//       });
//     }

//     if (user.isEmailVerified) {
//       return res.status(400).json({
//         success: false,
//         message: "Email is already verified"
//       });
//     }

//     // Verify the email
//     user.isEmailVerified = true;
//     user.emailVerificationToken = undefined; // Remove the token
//     await user.save();

//     res.json({
//       message: "Email verified successfully",
//       user: {
//         _id: user._id,
//         name: user.name,
//         email: user.email,
//         isEmailVerified: user.isEmailVerified,
//       },
//     });
//   } catch (err) {
//     console.error('Email verification error:', err);
//     return res.status(500).json({
//       success: false,
//       message: err.message
//     });
//   }
// });

/**
 * @swagger
 * /api/v1/users/verify-email:
 *   get:
 *     summary: Verify user email with token
 *     tags: [Users]
 *     parameters:
 *       - in: query
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: Email verification token
 *       - in: query
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *         description: User email address
 *     responses:
 *       200:
 *         description: Email verified successfully (HTML response)
 *         content:
 *           text/html:
 *             schema:
 *               type: string
 *       400:
 *         description: Invalid or expired token
 *       500:
 *         description: Server error
 */
// GET /users/verify-email - Verify email with token
router.get("/verify-email", async (req, res) => {
  const { token, email } = req.query;

  if (!token) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Verification Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #e74c3c; background-color: #fdf2f2; padding: 20px; border-radius: 5px; border: 1px solid #e74c3c; }
          .button { display: inline-block; padding: 10px 20px; background-color: #3498db; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px; }
        </style>
      </head>
      <body>
        <div class="error">
          <h1>❌ Verification Failed</h1>
          <p>Verification token is required.</p>
          <a href="${
            getFrontendBaseUrl(req)
          }" class="button">Go to Homepage</a>
        </div>
      </body>
      </html>
    `);
  }

  try {
    const user = await getUserModel(req).findOne({ emailVerificationToken: token });

    if (!user) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Verification Error</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #e74c3c; background-color: #fdf2f2; padding: 20px; border-radius: 5px; border: 1px solid #e74c3c; }
            .button { display: inline-block; padding: 10px 20px; background-color: #3498db; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px; }
          </style>
        </head>
        <body>
          <div class="error">
            <h1>❌ Verification Failed</h1>
            <p>Invalid or expired verification token.</p>
          </div>
        </body>
        </html>
      `);
    }

    if (user.isEmailVerified) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Already Verified</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .info { color: #f39c12; background-color: #fef9e7; padding: 20px; border-radius: 5px; border: 1px solid #f39c12; }
            .button { display: inline-block; padding: 10px 20px; background-color: #3498db; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px; }
          </style>
        </head>
        <body>
          <div class="info">
            <h1>⚠️ Already Verified</h1>
            <p>Your email address is already verified.</p>
          </div>
        </body>
        </html>
      `);
    }

    // Verify the email
    user.isEmailVerified = true;
    user.emailVerificationToken = undefined; // Remove the token
    await user.save();

    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Email Verified</title>
        <style>
          body { 
            font-family: Arial, sans-serif; 
            max-width: 600px; 
            margin: 50px auto; 
            padding: 20px; 
            text-align: center; 
            background-color: #f8f9fa;
          }
          .success { 
            color: #27ae60; 
            background-color: #d5f4e6; 
            padding: 30px; 
            border-radius: 10px; 
            border: 1px solid #27ae60; 
            box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
          }
          .button { 
            display: inline-block; 
            padding: 12px 24px; 
            background-color: #27ae60; 
            color: white; 
            text-decoration: none; 
            border-radius: 5px; 
            margin-top: 20px; 
            transition: background-color 0.3s;
          }
          .button:hover { 
            background-color: #219a52; 
          }
          .user-info {
            background-color: #ecf0f1;
            padding: 15px;
            border-radius: 5px;
            margin: 20px 0;
            color: #2c3e50;
          }
          h1 { margin-bottom: 10px; }
          p { margin: 10px 0; }
        </style>
      </head>
      <body>
        <div class="success">
          <h1>✅ Email Verified Successfully!</h1>
          <p>Congratulations! Your email address has been verified.</p>
          
          <div class="user-info">
            <h3>Account Details:</h3>
            <p><strong>Name:</strong> ${user.name}</p>
            <p><strong>Email:</strong> ${user.email}</p>
            <p><strong>Status:</strong> Verified ✓</p>
          </div>
          
          <p>You can now log in to your account and enjoy all our features.</p>
        </div>
      </body>
      </html>
    `);
  } catch (err) {
    console.error("Email verification error:", err);
    return res.status(500).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Server Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #e74c3c; background-color: #fdf2f2; padding: 20px; border-radius: 5px; border: 1px solid #e74c3c; }
          .button { display: inline-block; padding: 10px 20px; background-color: #3498db; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px; }
        </style>
      </head>
      <body>
        <div class="error">
          <h1>❌ Server Error</h1>
          <p>An error occurred while verifying your email. Please try again later.</p>
        </div>
      </body>
      </html>
    `);
  }
});

// POST /users/verify-email - Verify email with token (mobile app compatibility)
router.post("/verify-email", async (req, res) => {
  try {
    const token = req.body?.token;

    if (!token) {
      return res.status(400).json({
        success: false,
        message: "Verification token is required",
      });
    }

    const user = await getUserModel(req).findOne({ emailVerificationToken: token });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired verification token",
      });
    }

    if (user.isEmailVerified) {
      return res.status(200).json({
        success: true,
        message: "Email already verified",
      });
    }

    user.isEmailVerified = true;
    user.emailVerificationToken = undefined;
    await user.save();

    return res.status(200).json({
      success: true,
      message: "Email verified successfully",
    });
  } catch (err) {
    console.error("Email verification (POST) error:", err);
    return res.status(500).json({
      success: false,
      message: "An error occurred while verifying email",
    });
  }
});

// Add these routes to your users.js file

/**
 * @swagger
 * /api/v1/users/forgot-password:
 *   post:
 *     summary: Request password reset
 *     tags: [Users]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - email
 *             properties:
 *               email:
 *                 type: string
 *                 example: user@example.com
 *     responses:
 *       200:
 *         description: Password reset email sent (if account exists)
 *       400:
 *         description: Email is required
 */
// POST /users/forgot-password - Request password reset
router.post("/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const user = await getUserModel(req).findOne({ email });

    if (!user) {
      return res.json({
        success: true,
        message:
          "If an account with that email exists, a password reset link has been sent.",
      });
    }

    // Generate password reset token
    const resetToken = crypto.randomBytes(32).toString("hex");
    const resetTokenExpiry = new Date(Date.now() + 3600000); // 1 hour from now

    // Save reset token to user
    user.passwordResetToken = resetToken;
    user.passwordResetTokenExpiry = resetTokenExpiry;
    await user.save();

    // Get the actual host from the request or use environment variable
    const protocol = req.protocol;
    const host = req.get('host');
    
    // For mobile devices, use the server's actual IP address
    const baseUrl = (process.env.BACKEND_URL || `${protocol}://${host}`).replace(/\/$/, "");
    const apiBase = (process.env.API_URL || "/api/v1").trim();

    const dbQuery = req.dbName ? `&db=${encodeURIComponent(req.dbName)}` : "";
    const resetUrl = `${baseUrl}${apiBase}/users/reset-password?token=${resetToken}&email=${encodeURIComponent(email)}${dbQuery}`;

    console.log('Generated reset URL:', resetUrl);
    console.log('Request host:', host);
    console.log('Protocol:', protocol);

    const mailOptions = {
      to: email,
      subject: "Password Reset Request",
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; margin: 0; padding: 0; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background-color: #f8f9fa; padding: 20px; text-align: center; border-radius: 5px; }
            .content { padding: 20px; background-color: #fff; border: 1px solid #dee2e6; border-radius: 5px; margin-top: 10px; }
            .button { 
              display: inline-block; 
              padding: 12px 24px; 
              background-color: #007bff; 
              color: white !important; 
              text-decoration: none; 
              border-radius: 5px; 
              margin: 20px 0;
              font-weight: bold;
            }
            .warning { color: #856404; background-color: #fff3cd; padding: 15px; border-radius: 5px; border: 1px solid #ffeaa7; margin: 15px 0; }
            .footer { text-align: center; margin-top: 20px; color: #6c757d; font-size: 14px; }
            .link-text { 
              word-break: break-all; 
              color: #007bff; 
              font-size: 12px;
              display: block;
              margin: 10px 0;
            }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1>🔐 Password Reset Request</h1>
            </div>
            <div class="content">
              <p>Hello ${user.name},</p>
              <p>We received a request to reset your password for your account.</p>
              <p>Click the button below to reset your password:</p>
              <p style="text-align: center;">
                <a href="${resetUrl}" class="button">Reset Password</a>
              </p>
              <div class="warning">
                <strong>⚠️ Important:</strong>
                <ul>
                  <li>This link will expire in 1 hour</li>
                  <li>If you didn't request this reset, please ignore this email</li>
                  <li>For security reasons, don't share this link with anyone</li>
                </ul>
              </div>
              <p><strong>Or copy and paste this link:</strong></p>
              <div class="link-text">${resetUrl}</div>
            </div>
            <div class="footer">
              <p>This email was sent automatically. Please do not reply.</p>
            </div>
          </div>
        </body>
        </html>
      `,
    };

    // Respond immediately so the client doesn't time out waiting for SMTP
    res.json({
      success: true,
      message:
        "If an account with that email exists, a password reset link has been sent.",
    });

    // Send email in the background (non-blocking)
    sendMailSafe(mailOptions, "user_forgot_password")
      .then((emailResult) => {
        if (emailResult.ok) {
          console.log("Password reset email sent successfully to:", email);
        } else {
          console.warn("Password reset email was not sent:", emailResult.reason || emailResult.error?.message || "unknown_error");
        }
      })
      .catch((emailError) => {
        console.error("Error sending password reset email:", emailError);
      });
  } catch (err) {
    console.error("Forgot password error:", err);
    return res.status(500).json({
      success: false,
      message: "An error occurred while processing your request",
    });
  }
});

/**
 * @swagger
 * /api/v1/users/verify-reset-token:
 *   get:
 *     summary: Verify password reset token
 *     tags: [Users]
 *     parameters:
 *       - in: query
 *         name: token
 *         required: true
 *         schema:
 *           type: string
 *         description: Password reset token
 *       - in: query
 *         name: email
 *         required: true
 *         schema:
 *           type: string
 *         description: User email address
 *     responses:
 *       200:
 *         description: Token is valid
 *       400:
 *         description: Invalid or expired token
 */
// GET /users/verify-reset-token - Verify reset token (optional, for frontend validation)
router.get("/verify-reset-token", async (req, res) => {
  const { token, email } = req.query;

  if (!token || !email) {
    return res.status(400).json({
      success: false,
      message: "Token and email are required",
    });
  }

  try {
    const user = await getUserModel(req).findOne({
      email: email,
      passwordResetToken: token,
      passwordResetTokenExpiry: { $gt: Date.now() },
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired reset token",
      });
    }

    res.json({
      success: true,
      message: "Token is valid",
      user: {
        email: user.email,
        name: user.name,
      },
    });
  } catch (err) {
    console.error("Verify reset token error:", err);
    return res.status(500).json({
      success: false,
      message: "An error occurred while verifying the token",
    });
  }
});

/**
 * @swagger
 * /api/v1/users/reset-password:
 *   post:
 *     summary: Reset password with token
 *     tags: [Users]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - token
 *               - email
 *               - newPassword
 *             properties:
 *               token:
 *                 type: string
 *                 example: abc123def456
 *               email:
 *                 type: string
 *                 example: user@example.com
 *               newPassword:
 *                 type: string
 *                 example: newPassword123
 *     responses:
 *       200:
 *         description: Password reset successful
 *       400:
 *         description: Invalid or expired token
 */
// POST /users/reset-password - Reset password with token
router.post("/reset-password", async (req, res) => {
  try {
    const { token, email, newPassword } = req.body;

    if (!token || !email || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Token, email, and new password are required",
      });
    }

    // Validate password strength
    if (newPassword.length < 6) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 6 characters long",
      });
    }

    const user = await getUserModel(req).findOne({
      email: email,
      passwordResetToken: token,
      passwordResetTokenExpiry: { $gt: Date.now() },
    });

    if (!user) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired reset token",
      });
    }

    // Update password and remove reset token
    user.passwordHash = bcrypt.hashSync(newPassword, 10);
    user.passwordResetToken = undefined;
    user.passwordResetTokenExpiry = undefined;
    await user.save();

    // Send confirmation email
    const mailOptions = {
      to: email,
      subject: "Password Reset Successful",
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background-color: #d4edda; padding: 20px; text-align: center; border-radius: 5px; }
            .content { padding: 20px; background-color: #fff; border: 1px solid #c3e6cb; border-radius: 5px; margin-top: 10px; }
            .button { display: inline-block; padding: 12px 24px; background-color: #28a745; color: white; text-decoration: none; border-radius: 5px; margin: 20px 0; }
            .footer { text-align: center; margin-top: 20px; color: #6c757d; font-size: 14px; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1>✅ Password Reset Successful</h1>
            </div>
            <div class="content">
              <p>Hello ${user.name},</p>
              <p>Your password has been successfully reset.</p>
              <p>You can now log in to your account with your new password.</p>
              <a href="${
                getFrontendBaseUrl(req)
              }/login" class="button">Go to Login</a>
              <p><strong>If you didn't reset your password, please contact our support team immediately.</strong></p>
            </div>
            <div class="footer">
              <p>This email was sent automatically. Please do not reply.</p>
            </div>
          </div>
        </body>
        </html>
      `,
    };

    try {
      await sendMailSafe(mailOptions, "user_password_reset_confirmation");
      console.log("Password reset confirmation email sent to:", email);
    } catch (emailError) {
      console.warn("Password reset confirmation email failed:", emailError?.message);
    }

    res.json({
      success: true,
      message:
        "Password has been reset successfully. You can now log in with your new password.",
    });
  } catch (err) {
    console.error("Reset password error:", err);
    return res.status(500).json({
      success: false,
      message: "An error occurred while resetting your password",
    });
  }
});

// GET /users/reset-password - HTML page for password reset
router.get("/reset-password", async (req, res) => {
  const { token, email } = req.query;
  const dbName = req.dbName;

  console.log("Reset password GET request:", { token, email });

  if (!token || !email) {
    return res.status(400).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Invalid Reset Link</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #e74c3c; background-color: #fdf2f2; padding: 20px; border-radius: 5px; border: 1px solid #e74c3c; }
        </style>
      </head>
      <body>
        <div class="error">
          <h1>❌ Invalid Reset Link</h1>
          <p>This password reset link is invalid or incomplete.</p>
        </div>
      </body>
      </html>
    `);
  }

  try {
    console.log("Looking for user with token and checking expiry...");
    console.log("Current time:", new Date());

    const user = await getUserModel(req).findOne({
      email: email,
      passwordResetToken: token,
    });

    console.log("User found:", user ? "Yes" : "No");
    if (user) {
      console.log("Token expiry time:", user.passwordResetTokenExpiry);
      console.log("Token expired?", user.passwordResetTokenExpiry < new Date());
    }

    // Check if user exists and token is valid
    if (
      !user ||
      !user.passwordResetTokenExpiry ||
      user.passwordResetTokenExpiry < new Date()
    ) {
      return res.status(400).send(`
        <!DOCTYPE html>
        <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>Expired Reset Link</title>
          <style>
            body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
            .error { color: #e74c3c; background-color: #fdf2f2; padding: 20px; border-radius: 5px; border: 1px solid #e74c3c; }
            .button { display: inline-block; padding: 10px 20px; background-color: #3498db; color: white; text-decoration: none; border-radius: 5px; margin-top: 20px; }
          </style>
        </head>
        <body>
          <div class="error">
            <h1>⏰ Reset Link Expired</h1>
            <p>This password reset link has expired or is invalid.</p>
            <a href="${getFrontendBaseUrl(req)}/forgot-password" class="button">Request New Reset Link</a>
          </div>
        </body>
        </html>
      `);
    }

    console.log("Token is valid, showing reset form");

    // Use a same-origin relative API path to avoid mixed-content issues behind proxies.
    const apiBase = (process.env.API_URL || "/api/v1").trim();
    const apiUrl = `${apiBase}/users/reset-password${dbName ? `?db=${encodeURIComponent(dbName)}` : ""}`;

    res.send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Reset Password</title>
        <style>
          body { 
            font-family: Arial, sans-serif; 
            max-width: 600px; 
            margin: 50px auto; 
            padding: 20px; 
            background-color: #f8f9fa;
          }
          .container { 
            background-color: white; 
            padding: 30px; 
            border-radius: 10px; 
            box-shadow: 0 4px 6px rgba(0, 0, 0, 0.1);
          }
          .form-group { margin-bottom: 20px; }
          label { display: block; margin-bottom: 5px; font-weight: bold; }
          input[type="password"] { 
            width: 100%; 
            padding: 10px; 
            border: 1px solid #ddd; 
            border-radius: 5px; 
            font-size: 16px;
            box-sizing: border-box;
          }
          .button { 
            background-color: #007bff; 
            color: white; 
            padding: 12px 24px; 
            border: none; 
            border-radius: 5px; 
            cursor: pointer; 
            font-size: 16px;
            width: 100%;
          }
          .button:hover { background-color: #0056b3; }
          .button:disabled { background-color: #6c757d; cursor: not-allowed; }
          .user-info { 
            background-color: #e9f7ff; 
            padding: 15px; 
            border-radius: 5px; 
            margin-bottom: 20px;
          }
          .requirements {
            font-size: 14px;
            color: #666;
            margin-top: 5px;
          }
          .message {
            padding: 12px;
            border-radius: 5px;
            margin: 10px 0;
            display: none;
            font-size: 14px;
          }
          .message.success {
            background-color: #d4edda;
            color: #155724;
            border: 1px solid #c3e6cb;
          }
          .message.error {
            background-color: #f8d7da;
            color: #721c24;
            border: 1px solid #f5c6cb;
          }
          .message.show {
            display: block;
          }
          .debug-info {
            background-color: #f8f9fa;
            padding: 10px;
            border-radius: 5px;
            font-size: 12px;
            margin: 10px 0;
            color: #6c757d;
          }
        </style>
      </head>
      <body>
        <div class="container">
          <h1>🔐 Reset Your Password</h1>
          
          <div class="user-info">
            <p><strong>Account:</strong> ${user.name}</p>
            <p><strong>Email:</strong> ${email}</p>
          </div>

          <div id="message" class="message"></div>
          
          <form id="resetForm">
            <div class="form-group">
              <label for="newPassword">New Password:</label>
              <input type="password" id="newPassword" name="newPassword" required minlength="6">
              <div class="requirements">Password must be at least 6 characters long</div>
            </div>
            
            <div class="form-group">
              <label for="confirmPassword">Confirm Password:</label>
              <input type="password" id="confirmPassword" name="confirmPassword" required minlength="6">
            </div>
            
            <button type="submit" class="button" id="submitBtn">Reset Password</button>
          </form>

          <div class="debug-info" id="debugInfo" style="display: none;">
            <strong>Debug Information:</strong><br>
            <span id="debugText"></span>
          </div>
        </div>
        
        <script>
          const form = document.getElementById('resetForm');
          const messageDiv = document.getElementById('message');
          const submitBtn = document.getElementById('submitBtn');
          const debugInfo = document.getElementById('debugInfo');
          const debugText = document.getElementById('debugText');

          // API endpoint (using relative path for mobile compatibility)
          const apiEndpoint = '${apiUrl}';

          function showMessage(text, type) {
            messageDiv.textContent = text;
            messageDiv.className = 'message ' + type + ' show';
            messageDiv.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }

          function showDebug(text) {
            debugText.textContent = text;
            debugInfo.style.display = 'block';
          }

          form.addEventListener('submit', async function(e) {
            e.preventDefault();
            
            const newPassword = document.getElementById('newPassword').value;
            const confirmPassword = document.getElementById('confirmPassword').value;
            
            // Clear previous messages
            messageDiv.className = 'message';
            
            // Validation
            if (newPassword !== confirmPassword) {
              showMessage('❌ Passwords do not match!', 'error');
              return false;
            }
            
            if (newPassword.length < 6) {
              showMessage('❌ Password must be at least 6 characters long!', 'error');
              return false;
            }

            // Disable submit button
            submitBtn.disabled = true;
            submitBtn.textContent = 'Resetting...';

            const requestData = {
              token: '${token}',
              email: '${email}',
              newPassword: newPassword
            };

            console.log('Sending reset request to:', apiEndpoint);
            console.log('Request data:', { ...requestData, newPassword: '[HIDDEN]' });

            try {
              const response = await fetch(apiEndpoint, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  'Accept': 'application/json'
                },
                body: JSON.stringify(requestData)
              });

              console.log('Response status:', response.status);
              
              let data;
              const contentType = response.headers.get('content-type');
              
              if (contentType && contentType.includes('application/json')) {
                data = await response.json();
              } else {
                const text = await response.text();
                console.error('Non-JSON response:', text);
                throw new Error('Server returned non-JSON response');
              }

              console.log('Response data:', data);

              if (response.ok && data.success) {
                showMessage('✅ ' + (data.message || 'Password reset successful! Redirecting to login...'), 'success');
                
                // Redirect to login after 2 seconds
                setTimeout(() => {
                  window.location.href = '${getFrontendBaseUrl(req)}/login';
                }, 2000);
              } else {
                showMessage('❌ ' + (data.message || 'Failed to reset password. Please try again.'), 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = 'Reset Password';
              }
            } catch (error) {
              console.error('Error details:', error);
              showMessage('❌ An error occurred. Please check your internet connection and try again.', 'error');
              showDebug('Error: ' + error.message + ' | API: ' + apiEndpoint);
              submitBtn.disabled = false;
              submitBtn.textContent = 'Reset Password';
            }
          });
        </script>
      </body>
      </html>
    `);
  } catch (err) {
    console.error("Reset password page error:", err);
    return res.status(500).send(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>Server Error</title>
        <style>
          body { font-family: Arial, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; text-align: center; }
          .error { color: #e74c3c; background-color: #fdf2f2; padding: 20px; border-radius: 5px; border: 1px solid #e74c3c; }
        </style>
      </head>
      <body>
        <div class="error">
          <h1>❌ Server Error</h1>
          <p>An error occurred while loading the password reset page.</p>
          <p style="font-size: 12px; color: #666;">${err.message}</p>
        </div>
      </body>
      </html>
    `);
  }
});

/**
 * @swagger
 * /api/v1/users/profile:
 *   get:
 *     summary: Get current authenticated user's profile
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Profile fetched successfully
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: User not found
 */
router.get("/profile", async (req, res) => {
  try {
    const userId = req.auth?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const user = await getUserModel(req).findById(userId).select("-passwordHash");

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const userJson = user.toObject();

    // Surface whether this driver/store is company-run (not a partner) so client apps can
    // route them to their own dashboard instead of the partner driver/store-owner experience.
    if (user.isDriver) {
      const driver = await req.dbModels.Driver.findOne({ user: userId }).select("isCompanyOwned");
      userJson.isCompanyOwnedDriver = Boolean(driver?.isCompanyOwned);
    }
    Object.assign(userJson, await getCompanyStoreRole(req, user));

    return res.status(200).json({
      success: true,
      user: userJson,
    });
  } catch (error) {
    console.error("Get profile error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while fetching profile",
    });
  }
});

router.get("/me", async (req, res) => {
  try {
    const userId = req.auth?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const user = await getUserModel(req).findById(userId).select("-passwordHash");

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      user,
    });
  } catch (error) {
    console.error("Get current user error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while fetching current user",
    });
  }
});

router.post("/upgrade-role", async (req, res) => {
  try {
    const userId = req.auth?.userId;
    const roleType = String(req.body?.roleType || "").trim().toLowerCase();

    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized" });
    }

    if (!["driver", "store_owner", "storeowner"].includes(roleType)) {
      return res.status(400).json({ success: false, message: "Only the driver or store owner role can be requested." });
    }

    const User = getUserModel(req);
    const user = await User.findById(userId);

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    if (req.body?.email && String(req.body.email).trim().toLowerCase() !== String(user.email).trim().toLowerCase()) {
      return res.status(403).json({ success: false, message: "You can only upgrade your own account." });
    }

    if (roleType === "store_owner" || roleType === "storeowner") {
      user.isStoreOwner = true;
      user.storeOwnerApprovalStatus = "pending";
      await user.save();

      const { Store } = req.dbModels;
      await Store.findOneAndUpdate(
        { owner: user._id },
        {
          $set: { name: user.name || "Store", email: user.email, phone: user.phone || "", address: user.street || "Pending setup" },
          $setOnInsert: { owner: user._id, approvalStatus: "pending", isVerified: false, isOpen: true },
        },
        { new: true, upsert: true, setDefaultsOnInsert: true }
      );

      return res.status(200).json({
        success: true,
        message: "Your store owner application is pending. Complete your store details in the AGES Store app before admin review.",
        needsStoreSetup: true,
        user: {
          _id: user._id,
          name: user.name,
          email: user.email,
          phone: user.phone,
          isStoreOwner: true,
          storeOwnerApprovalStatus: "pending",
        },
      });
    }

    const { Driver } = req.dbModels;
    user.isDriver = true;
    user.role = "driver";
    await user.save();

    const driver = await Driver.findOneAndUpdate(
      { user: user._id },
      {
        $set: { name: user.name, email: user.email, phone: user.phone },
        $setOnInsert: { user: user._id, approvalStatus: "pending", isAvailable: false },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    return res.status(200).json(await authSecurity.login(req, user, "upgrade", {
      success: true,
      message: "Your driver application was submitted for admin approval.",
      needsSetup: true,
      driverId: driver._id,
    }));
  } catch (error) {
    console.error("Role upgrade error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to upgrade the account to driver right now.",
    });
  }
});

/**
 * @swagger
 * /api/v1/users/admin/assign-role:
 *   post:
 *     summary: Admin assigns the driver or store owner role to an existing user
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 */
router.post("/admin/assign-role", async (req, res) => {
  try {
    if (!req.auth?.isAdmin) {
      return res.status(403).json({ success: false, message: "Admin access required" });
    }

    const email = String(req.body?.email || "").trim().toLowerCase();
    const roleType = String(req.body?.roleType || "").trim().toLowerCase();

    if (!email) {
      return res.status(400).json({ success: false, message: "An email address is required." });
    }

    if (!["driver", "store_owner", "storeowner"].includes(roleType)) {
      return res.status(400).json({ success: false, message: "Only the driver or store owner role can be assigned." });
    }

    const User = getUserModel(req);
    const user = await User.findOne({ email });

    if (!user) {
      return res.status(404).json({ success: false, message: "No user found with that email address." });
    }

    const kind = roleType === "driver" ? "driver" : "store";
    const Model = kind === "store" ? req.dbModels.Store : req.dbModels.Driver;
    const link = kind === "store" ? "owner" : "user";
    const participant = await Model.db.transaction(async (session) => {
      const current = await Model.findOne({ [link]: user._id }).session(session);
      const before = current ? accountManagement.snapshot(current) : null;
      if (kind === "store") {
        user.isStoreOwner = true;
        user.storeOwnerApprovalStatus = "approved";
      } else {
        user.isDriver = true;
        user.role = "driver";
      }
      await user.save({ session });
      const fields = kind === "store"
        ? { name: user.name || "Store", email: user.email, phone: user.phone || "", address: user.street || "Pending setup" }
        : { name: user.name, email: user.email, phone: user.phone };
      const updated = await Model.findOneAndUpdate({ [link]: user._id }, {
        $set: { ...fields, approvalStatus: "approved", approvedAt: new Date(), approvedBy: req.auth.userId },
        $setOnInsert: { [link]: user._id, ...(kind === "store" ? { isVerified: false, isOpen: true } : { isAvailable: false }) },
        $inc: { financeVersion: 1 },
      }, { new: true, upsert: true, setDefaultsOnInsert: true, session });
      await req.dbModels.AccountAudit.create([{ kind, account: updated._id, actor: req.auth.userId,
        action: "assign-role", before: before || {}, after: accountManagement.snapshot(updated) }], { session });
      return updated;
    });
    return res.status(200).json({
      success: true,
      message: `${user.name || user.email} was assigned the ${kind === "store" ? "store owner" : "driver"} role.`,
      user: { _id: user._id, name: user.name, email: user.email, phone: user.phone,
        ...(kind === "store" ? { isStoreOwner: true, storeOwnerApprovalStatus: "approved" } : { isDriver: true, role: user.role }) },
      [kind === "store" ? "storeId" : "driverId"]: participant._id,
    });
  } catch (error) {
    console.error("Admin role assignment error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to assign the role right now.",
    });
  }
});

/**
 * @swagger
 * /api/v1/users/profile:
 *   put:
 *     summary: Update current authenticated user's profile
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               name:
 *                 type: string
 *               phone:
 *                 type: string
 *               street:
 *                 type: string
 *               apartment:
 *                 type: string
 *               city:
 *                 type: string
 *               zip:
 *                 type: string
 *               country:
 *                 type: string
 *               address:
 *                 type: string
 *               address2:
 *                 type: string
 *     responses:
 *       200:
 *         description: Profile updated successfully
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: User not found
 */
router.put("/profile", async (req, res) => {
  try {
    const userId = req.auth?.userId;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const updates = {};
    const mapField = (source, target) => {
      if (Object.prototype.hasOwnProperty.call(req.body, source)) {
        updates[target] = req.body[source] ?? "";
      }
    };

    mapField("name", "name");
    mapField("phone", "phone");
    mapField("city", "city");
    mapField("zip", "zip");
    mapField("country", "country");
    mapField("street", "street");
    mapField("apartment", "apartment");
    mapField("address", "address");
    mapField("address2", "address2");

    const updatedUser = await getUserModel(req)
      .findByIdAndUpdate(userId, updates, { new: true })
      .select("-passwordHash");

    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Profile updated successfully",
      user: updatedUser,
    });
  } catch (error) {
    console.error("Update profile error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while updating profile",
    });
  }
});

/**
 * @swagger
 * /api/v1/users/{id}:
 *   delete:
 *     summary: Delete a user
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID
 *     responses:
 *       200:
 *         description: User deleted successfully
 *       401:
 *         description: Unauthorized
 *       403:
 *         description: Forbidden
 *       404:
 *         description: User not found
 *       409:
 *         description: Active transactions or payouts must be resolved first
 *       503:
 *         description: Uploaded media deletion is temporarily unavailable
 *       500:
 *         description: Server error
 */
router.delete("/:id", async (req, res) => {
  try {
    const normalizeId = (value) =>
      String(value || "")
        .trim()
        .replace(/^['\"]|['\"]$/g, "")
        .toLowerCase();

    const requesterId = req.auth?.userId || req.auth?.sub;
    const isAdmin = !!req.auth?.isAdmin;
    const targetUserId = req.params.id;
    const requesterIdStr = normalizeId(requesterId);
    const targetUserIdStr = normalizeId(targetUserId);

    if (!requesterIdStr) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    if (!targetUserIdStr) {
      return res.status(400).json({
        success: false,
        message: "User ID is required",
      });
    }

    const isSelfDelete = targetUserIdStr === "me" || targetUserIdStr === requesterIdStr;

    if (!isAdmin && !isSelfDelete) {
      return res.status(403).json({
        success: false,
        message: "You can only delete your own account",
      });
    }

    const idToDelete = !isAdmin && isSelfDelete ? requesterIdStr : targetUserIdStr;

    if (isSelfDelete) {
      if (!mongoose.isValidObjectId(idToDelete)) {
        return res.status(400).json({ success: false, message: "Invalid user ID" });
      }
      const deleted = await deleteAccount(req.dbModels, idToDelete);
      if (!deleted) {
        return res.status(404).json({ success: false, message: "User not found" });
      }
      return res.status(200).json({ success: true, message: "Account and associated personal data deleted successfully" });
    }

    const deletedUser = await getUserModel(req)
      .findByIdAndDelete(idToDelete)
      .select("-passwordHash");

    if (!deletedUser) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(200).json({
      success: true,
      message: "User deleted successfully",
      user: deletedUser,
    });
  } catch (error) {
    console.error("Delete user error:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while deleting user",
    });
  }
});

/**
 * @swagger
 * /api/v1/users/{id}:
 *   get:
 *     summary: Get user by ID
 *     tags: [Users]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *         description: User ID
 *     responses:
 *       200:
 *         description: User details retrieved
 *       500:
 *         description: User not found
 */
router.get("/:id", async (req, res) => {
  if (!isObjectIdLike(req.params.id)) {
    return res.status(400).json({
      message: "Invalid user ID format.",
    });
  }

  const user = await getUserModel(req).findById(req.params.id).select("-passwordHash");

  if (!user) {
    return res
      .status(404)
      .json({ message: "The user with the given ID was not found." });
  }
  return res.send(user);
});

module.exports = router;
