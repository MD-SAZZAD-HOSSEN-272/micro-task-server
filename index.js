const express = require("express");
const admin = require("firebase-admin");
const { MongoClient, ServerApiVersion, ObjectId } = require("mongodb");
require("dotenv").config();
const app = express();
const cors = require("cors");
const port = process.env.PORT || 4000;
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);



const serviceAccount = require("./micro-task-firebase-adminsdk-.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});


app.use(cors());
app.use(express.json());

const uri = `${process.env.DATABASE_URL}`;

// Create a MongoClient with a MongoClientOptions object to set the Stable API version
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
});

async function run() {
  try {
    // Connect the client to the server	(optional starting in v4.7)
    // await client.connect();

    const userCollection = client.db("micro-task").collection("user");
    const taskCollections = client.db("micro-task").collection("tasks");
    const packageCollections = client.db("micro-task").collection("package");
    const paymentCollections = client.db("micro-task").collection("payments");
    const notificationCollection = client
      .db("micro-task")
      .collection("notification");
    const taskSubmissionCollections = client
      .db("micro-task")
      .collection("submission");
    const withdrawalsCollections = client
      .db("micro-task")
      .collection("withdrawals");

    // custom middleware

    const firebaseVerify = async (req, res, next) => {
      const token = req?.headers?.authorization?.split(" ")[1];
      if(!token){
        return res.status(401).send({message: 'unauthorize access'})
      }
      try{
        const decoded = await admin.auth().verifyIdToken(token)
        req.decoded = decoded
        next()
      }
      catch(err) {
        return res.status(403).send({ message: 'forbidden access' })
      }
    };

    const adminVerify = async(req, res, next) => {
      const email = req.decoded.email;
      const query = {email}
      const result = await userCollection.findOne(query);
      if(!result || result.role !== 'admin'){
        return res.status(403).send({ message: 'forbidden access' })
      }
      next()
    }
    const buyerVerify = async(req, res, next) => {
      const email = req.decoded.email;
      const query = {email}
      const result = await userCollection.findOne(query);
      if(!result || result.role !== 'buyer'){
        return res.status(403).send({ message: 'forbidden access' })
      }
      next()
    }
    const workerVerify = async(req, res, next) => {
      const email = req.decoded.email;
      const query = {email}
      const result = await userCollection.findOne(query);
      if(!result || result.role !== 'worker'){
        return res.status(403).send({ message: 'forbidden access' })
      }
      next()
    }

    // payment method of stripe

    app.post("/payment", async (req, res) => {
      try {
        const { packageId, email, amount, paymentMethod, transactionId } =
          req.body;

        // 1 update parcel's payment status

        const singlePackage = await packageCollections.findOne({
          _id: new ObjectId(packageId),
        });

        const updateDoc = {
          $inc: {
            coin: singlePackage.coins,
          },
        };

        const singleUser = await userCollection.updateOne(
          { email },
          updateDoc,
          { upsert: true }
        );

        console.log(singleUser);
        if (singleUser.modifiedCount === 0) {
          return res.status(404).send({ message: "can't update coin" });
        }

        const paymentDoc = {
          packageId,
          email,
          amount,
          paymentMethod,
          transactionId,
          paid_at_string: new Date().toISOString(),
          paidAt: new Date(),
        };
        const paymentResult = await paymentCollections.insertOne(paymentDoc);
        res.status(201).send({
          message: "Payment recorded",
          insertedId: paymentResult.insertedId,
        });
      } catch (error) {
        console.error("Payment processing failed:", error);
        res.status(500).send({ message: "Failed to record payment" });
      }
    });

    app.post("/create-payment-intent", async (req, res) => {
      const { amount } = req.body; // amount in dollars

      try {
        const paymentIntent = await stripe.paymentIntents.create({
          amount: amount, // Stripe needs cents
          currency: "usd",
          payment_method_types: ["card"],
        });

        res.send({
          clientSecret: paymentIntent.client_secret,
        });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    });

    app.get("/payments",firebaseVerify, buyerVerify, async (req, res) => {
      const email = req.query.email;
      if (!email) return res.status(400).send({ message: "Email is required" });

      const result = await paymentCollections
        .find({ email })
        .sort({ paidAt: -1 })
        .toArray();

      res.send(result);
    });

    // withdraw

    app.get("/withdrawals",firebaseVerify, adminVerify, async (req, res) => {
      const status = req.query.status || "pending";
      const data = await withdrawalsCollections.find({ status }).toArray();
      res.send(data);
    });

    app.patch("/withdrawals/approve/:id", async (req, res) => {
      const { id } = req.params;
      const { email, coin, status } = req.body;

      const withdraw = await withdrawalsCollections.findOne({
        _id: new ObjectId(id),
      });

      if (withdraw) {
        const result1 = await withdrawalsCollections.updateOne(
          { _id: new ObjectId(id) },
          { $set: { status: "approved" } }
        );
        const result2 = await userCollection.updateOne(
          { email },
          { $inc: { coin: -parseFloat(coin) } }
        );

        if (status === "approved") {
          await notificationCollection.insertOne({
            message: `Your withdrawal request of $${withdraw.withdrawal_amount} has been approved.`,
            toEmail: withdraw.worker_email,
            actionRoute: "/dashboard/worker-home",
            time: new Date(),
          });
        }

        res.send({
          updated: result1.modifiedCount > 0 && result2.modifiedCount > 0,
        });
      }
    });

    app.post("/withdrawals", async (req, res) => {
      const data = req.body;
      console.log(data);
      const result = await withdrawalsCollections.insertOne(data);
      if (result) {
        const updateDoc = {
          $inc: {
            coin: -data.withdrawal_coin || 0,
          },
        };
        const user = await userCollection.updateOne(
          { email: data.worker_email },
          updateDoc
        );
        if (user.modifiedCount === 0) {
          res.status(404).send({ message: "user coin update fail" });
        }
        res.status(201).send({
          message: "withdraw request submitted",
          insertedId: result.insertedId,
          modifiedCount: user,
        });
      }
    });

    // user apis
    app.post("/users", async (req, res) => {
      const data = req.body;
      // console.log(data);
      const query = { email: req.body.email };
      const isAlreadyHave = await userCollection.findOne(query);
      if (isAlreadyHave) {
        res.send({ message: "the user already here" });
        return;
      }

      const result = await userCollection.insertOne(data);
      res.send(result);

      // console.log(data);
    });

    app.patch("/user", async (req, res) => {
      const data = req.body;
      const query = { email: data.email };
      console.log(data);
      const updateDoc = {
        $set: { role: data.role },
      };
      const result = await userCollection.updateOne(query, updateDoc);
      res.send(result)
    });

    app.patch("/user-coin/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const newUser = await userCollection.findOne(query);
      if (!newUser) {
        res.status(404).send({ message: "user not found" });
      }
      console.log(newUser);
      console.log(newUser.role);
      if (newUser.role === "worker") {
        newUser.coin = (newUser.coin || 0) + 10;
      }
      if (newUser.role === "buyer") {
        newUser.coin = (newUser.coin || 0) + 50;
      }
      const updateDoc = {
        $set: {
          coin: newUser.coin,
        },
      };
      const result = await userCollection.updateOne(query, updateDoc, {
        upsert: true,
      });
      res.send(result);
    });

    app.get("/user", async (req, res) => {
      const { email } = req.query;
      const query = { email: email };
      const result = await userCollection.findOne(query);
      res.send(result);
    });

    app.get("/users", firebaseVerify, adminVerify, async (req, res) => {
      const result = await userCollection.find().toArray();
      res.send(result);
    });

    app.get("/users/sort/by-role", async (req, res) => {
      const query = { role: "worker" };
      const result = await userCollection
        .find(query)
        .sort({ coin: -1 })
        .limit(6)
        .toArray();
      res.send(result);
    });

    // PATCH: update user role
    app.patch("/users/role/:id", async (req, res) => {
      const id = req.params.id;
      const { role } = req.body;
      const query = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: { role: role },
      };
      const result = await userCollection.updateOne(query, updateDoc);
      res.send(result);
    });

    // DELETE: delete user
    app.delete("/users/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await userCollection.deleteOne(query);
      res.send(result);
    });

    // Notification api

    app.get("/notifications", async (req, res) => {
      const email = req.query.email;
      const result = await notificationCollection
        .find({ toEmail: email })
        .sort({ time: -1 })
        .toArray();
      res.send(result);
    });

    // home layout's api

    app.get("/buyer-stats",firebaseVerify, async (req, res) => {
      const email = req.query.email;

      const tasks = await taskCollections
        .find({ buyer_email: email })
        .toArray();
      const payments = await paymentCollections.find({ email }).toArray();

      const totalTasks = tasks.length;
      const pendingWorkers = tasks.reduce(
        (sum, task) => sum + (task.required_workers || 0),
        0
      );
      const totalPaid = payments.reduce(
        (sum, pay) => sum + (pay.amount || 0),
        0
      );

      res.send({
        totalTasks,
        pendingWorkers,
        totalPaid,
      });
    });

    app.get("/worker-stats", async (req, res) => {
      const email = req.query.email;

      const submissions = await taskSubmissionCollections
        .find({ worker_email: email })
        .toArray();

      const totalSubmissions = submissions.length;
      const pendingSubmissions = submissions.filter(
        (s) => s.status === "pending"
      ).length;
      const totalEarnings = submissions
        .filter((s) => s.status === "approved")
        .reduce((sum, s) => sum + (s.payable_amount || 0), 0);

      res.send({ totalSubmissions, pendingSubmissions, totalEarnings });
    });

    

    app.get("/admin-stats", async (req, res) => {
      const users = await userCollection.find().toArray();

      const totalWorkers = users.filter(
        (user) => user.role === "worker"
      ).length;
      const totalBuyers = users.filter((user) => user.role === "buyer").length;
      const totalCoin = users.reduce((sum, u) => sum + (u.coin || 0), 0);

      const payments = await withdrawalsCollections
        .find({ status: "approved" })
        .toArray();
      const totalPayments = payments.reduce(
        (sum, p) => sum + (p.withdrawal_coin || 0),
        0
      );

      res.send({ totalWorkers, totalBuyers, totalCoin, totalPayments });
    });

    // tasks api

    app.post("/tasks", async (req, res) => {
      const newTask = req.body;
      const result = await taskCollections.insertOne(newTask);
      res.send(result);
    });

    app.get("/task/worker", firebaseVerify, workerVerify, async (req, res) => {
      const result = await taskCollections.find().toArray();
      res.send(result);
    });

    app.get("/tasks/worker/:id", async (req, res) => {
      const id = req.params.id;
      const task = await taskCollections.findOne({ _id: new ObjectId(id) });
      res.send(task);
    });

    app.get("/tasks", firebaseVerify, buyerVerify, async (req, res) => {
      const query = { buyer_email: req.query.email };
      const result = await taskCollections.find(query).toArray();
      res.send(result);
    });

    app.get("/tasks_admin", firebaseVerify, adminVerify, async (req, res) => {
      const result = await taskCollections.find().toArray();
      res.send(result);
    });

    app.delete("/tasks/:id", async (req, res) => {
      const id = req.params.id;
      const result = await taskCollections.deleteOne({ _id: new ObjectId(id) });
      res.send(result);
    });

    // task submission

    app.get("/submission-tasks", firebaseVerify, buyerVerify, async (req, res) => {
      const email = req.query.email;
      const result = await taskSubmissionCollections
        .find({ buyer_email: email })
        .toArray();
      res.send(result);
    });

    app.get("/approved-submissions", firebaseVerify, workerVerify, async (req, res) => {
      const email = req.query.email;
      const approved = await taskSubmissionCollections
        .find({ worker_email: email, status: "approved" })
        .toArray();
      res.send(approved);
    });

    app.post("/task-submission", async (req, res) => {
      const data = req.body;
      const result = await taskSubmissionCollections.insertOne(data);

      const newNotification = {
        message: `${data.worker_name || "A worker"} submitted a task "${
          data.task_title
        }"`,
        toEmail: data.buyer_email,
        actionRoute: "/dashboard/buyer-tasks",
        time: new Date(),
      };
      await notificationCollection.insertOne(newNotification);
      res.send(result);
    });

    app.get("/task-submission", firebaseVerify, workerVerify, async (req, res) => {
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 6;
      const skip = (page - 1) * limit;

      const email = req.query.email;
      const query = { worker_email: email };
      const total = await taskSubmissionCollections.countDocuments(query);
      const result = await taskSubmissionCollections
        .find(query)
        .skip(skip)
        .limit(limit)
        .toArray();
      res.send({ result, total });
    });

    app.patch("/submission-tasks/:id", async (req, res) => {
      const id = req.params.id;
      const { status } = req.body;
      const query = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: { status },
      };
      const task = await taskSubmissionCollections.findOne(query);
      if (task) {
        await taskSubmissionCollections.updateOne(query, updateDoc);
        let message = "";
        if (status === "approved") {
          message = `You have earned $${task.payable_amount} from ${task.buyer_name} for completing "${task.task_title}"`;
        } else if (status === "rejected") {
          message = `${task.buyer_name} rejected your submission for "${task.task_title}"`;
        }
        await notificationCollection.insertOne({
          message,
          toEmail: task.worker_email,
          actionRoute: "/dashboard/worker-home",
          time: new Date(),
        });
        return res.send({ success: true });
      }
      res.status(404).send({ success: false });
    });

    // package

    app.get("/package", async (req, res) => {
      const result = await packageCollections.find().toArray();
      res.send(result);
    });

    app.get("/package/:id", async (req, res) => {
      const id = req.params.id;
      const query = { _id: new ObjectId(id) };
      const result = await packageCollections.findOne(query);
      res.send(result);
    });

    // Send a ping to confirm a successful connection
    // await client.db("admin").command({ ping: 1 });
    // console.log(
    //   "Pinged your deployment. You successfully connected to MongoDB!"
    // );
  } finally {
    // Ensures that the client will close when you finish/error
    // await client.close();
  }
}
run().catch(console.dir);

app.get("/", (req, res) => {
  res.send("it is running");
});

app.listen(port, () => {
  console.log("it's running on port ", port);
});
