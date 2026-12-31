const jwt = require("jsonwebtoken");

// App users get tokens signed with the same secret, but only admin tokens
// carry a role, so a valid signature alone is not enough.
const verifyAdmin = (req, res, next) => {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token) {
    return res
      .status(401)
      .json({ success: false, message: "Access denied. No token provided." });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    return res.status(401).json({ success: false, message: "Invalid token." });
  }

  if (!decoded.role) {
    return res
      .status(403)
      .json({ success: false, message: "Admin access required." });
  }
  req.admin = decoded;
  next();
};

const verifySuperadmin = (req, res, next) =>
  verifyAdmin(req, res, () => {
    if (req.admin.role !== "superadmin") {
      return res
        .status(403)
        .json({ success: false, message: "Superadmin access required." });
    }
    next();
  });

module.exports = { verifyAdmin, verifySuperadmin };
