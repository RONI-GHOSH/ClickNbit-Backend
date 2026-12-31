const express = require('express');
const router = express.Router();
const { verifyAdmin } = require("../middleware/verifyAdmin");
const pool = require('../config/db');

router.get("/", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM categories ORDER BY id ASC");

    res.status(200).json({
      success: true,
      data: result.rows
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      success: false,
      message: "Server error fetching categories."
    });
  }
});

router.post("/", verifyAdmin, async (req, res) => {
  const { categoryName, image } = req.body;

  if (!categoryName || !image) {
    return res.status(400).json({
      success: false,
      message: "categoryName and image are required."
    });
  }

  try {
    const query = `
      INSERT INTO categories (category_name, image)
      VALUES ($1, $2)
      RETURNING *;
    `;

    const values = [categoryName, image];

    const result = await pool.query(query, values);

    res.status(201).json({
      success: true,
      message: "Category created successfully",
      category: result.rows[0]
    });

  } catch (error) {
    console.error(error);

    if (error.code === "23505") {
      return res.status(400).json({
        success: false,
        message: "Category with this name or image already exists."
      });
    }

    res.status(500).json({
      success: false,
      message: "Server error creating category."
    });
  }
});


module.exports= router;