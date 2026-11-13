// Snapshot from main before shared creation decisions; used only by parity tests.
router.post(`/new/:id`, function (req, res) {
  try {
    let email = req.headers.username;
    let token = req.headers.token;
    let id = req.params.id;
    if (mode === "solo") email = "noemail";
    //if (mode === "provider") checkSubscriptions();
    let account = readJSON("accounts/" + email + ".json");
    console.log(
      "creating server for " +
        email +
        "owns id? " +
        JSON.stringify(account.servers).includes(id)
    );
    console.log("../accounts/" + email + ".json");
    console.log("account", account);
    if (token === account.token || mode === "solo") {
      if (!fs.existsSync("servers/" + id + "/server.json")) {
        console.log(id);
        console.log(account.servers);
        if (creationSurvey.ownsSlot(account, id)) {
          console.log("debug: " + email + req.headers.username);
          if (account.servers == undefined) account.servers = [];
          let fullServers = 0;
          for (let i in account.servers) {
            if (account.servers[i] != undefined) {
              if (
                fs.existsSync("servers/" + account.servers[i] + "/server.json")
              )
                fullServers++;
            }
          }
          //add cors header
          res.header("Access-Control-Allow-Origin", "*");

          const datajson = readJSON("assets/data.json");
          let serverFolders = fs.readdirSync("servers");
          let numServers = 0;
          for (let i = 0; i < serverFolders.length; i++) {
            if (fs.existsSync("servers/" + i + "/server.json")) {
              numServers++;
            }
          }
          datajson.numServers = numServers;
          writeJSON("assets/data.json", datajson);
          let em = req.headers.username;

          let cid = "";
          console.log("debug: " + email + req.headers.username + em);
          if (
            creationSurvey.creationBranch(mode, account, config.maxServers, datajson.numServers) === 'free'
          ) {
            console.log("debug");
            if (
              req.body.software !== "undefined" &&
              req.body.version !== "undefined" &&
              req.body.name !== "undefined"
            ) {
              let server = {};
              server.name = req.body.name;
              server.software = req.body.software;
              server.version = req.body.version;
              server.specialDatapacks = req.body.addons;
              server.allowedAccounts = "";
              server.accountId = account.accountId;
              server.id = id;
              server.specialPlugins = [];
              if (!fs.existsSync("servers/" + id)) {
                fs.mkdirSync("servers/" + id);
              }
              writeJSON("servers/" + id + "/server.json", server);
              console.log("debuglog2 " + id + server.id);
              writeJSON("accounts/" + email + ".json", account);

              // Create automatic backup task every 6 hours
              try {
                schedules.createTask(
                  parseInt(id),
                  "Auto Backup (Every 6 Hours)",
                  "backup",
                  "0 */6 * * *" // CRON: every 6 hours at minute 0
                );
                console.log("Created automatic backup task for server " + id);
              } catch (err) {
                console.error("Error creating automatic backup task:", err);
              }
            }
                          // refresh keys before the ftp rebuild — the new
                          // server needs a key for its ftp user
                          security.refreshKeys();
                          try {
                            ftp.startFtpServer();
                          } catch (e) {
                            console.log("error restarting ftp container " + e);
                          }
            deferFirstRun(id, req.body);
            res
              .status(202)
              .json({ success: true, msg: `Success. Server created.` });
          } else if (creationSurvey.creationBranch(mode, account, config.maxServers, datajson.numServers) === 'capacity') {
            console.log(
              "max servers reached, " +
                config.maxServers +
                " " +
                datajson.numServers
            );
            res
              .status(400)
              .json({ success: false, msg: "Maximum servers reached." });
          } else {
            console.log("debug: " + email + req.headers.username + em);
            stripe.customers.list(
              {
                limit: 100,
                email: account.email,
              },
              function (err, customers) {
                if (err) {
                  console.log("Error listing Stripe customers for " + account.email);
                  console.log(err);
                  res.status(502).json({ success: false, msg: `Could not verify subscription. Please try again.` });
                } else {
                  //console.log("debug: " + account.email);

                  if (customers.data.length > 0) {
                    cid = customers.data[0].id;

                    //check the customer's subscriptions and return it
                    stripe.subscriptions.list(
                      {
                        customer: cid,
                        limit: 100,
                      },
                      function (err, subscriptions) {
                        if (err) {
                          console.log("Error listing Stripe subscriptions for " + account.email);
                          console.log(err);
                          res.status(502).json({ success: false, msg: `Could not verify subscription. Please try again.` });
                          return;
                        }
                        let subs = 0;
                        let planId = "";
                        //go through each item in the subscriptions.data array and if its not undefined, add 1 to the subscriptions variable
                        for (let i in subscriptions.data) {
                          console.log("plan object");
                          console.log(subscriptions.data[i].plan);
                          planId = subscriptions.data[i].plan.product;
                          if (subscriptions.data[i] != undefined) {
                            subs++;
                          }
                        }
                        let freeServers = 0;
                        if (account.freeServers != undefined) {
                          freeServers = parseInt(account.freeServers);
                        }
                        let canCreateServer = creationSurvey.stripeEligible(subs, freeServers, fullServers);
                        console.log(
                          "canCreateServer: " +
                            subs +
                            " " +
                            freeServers +
                            ">" +
                            fullServers
                        );
                        if (canCreateServer) {
                          try {
                            //read subscriptions.json
                            let subscriptionsJson = readJSON(
                              "logs/subscriptions.json"
                            );
                            //append basic info so it isn't marked as expired
                            subscriptionsJson.push({
                              serverId: id,
                              owner: email,
                              email: account.email,
                              storage: 0,
                              subscriptions: [
                                {
                                  status: "active",
                                  ended_at: null,
                                  current_period_end: Math.floor(Date.now() / 1000) + 86400,
                                  start_date: Math.floor(Date.now() / 1000),
                                }
                              ]
                            });
                            //write subscriptions.json  
                            writeJSON(
                              "logs/subscriptions.json",
                              subscriptionsJson
                            );
                          } catch (e) {
                            console.log("error writing subscriptions.json: " + e);
                          }
                          if (
                            em !== "noemail" &&
                            req.body.software !== "undefined" &&
                            req.body.version !== "undefined" &&
                            req.body.name !== "undefined"
                          ) {
                            console.log(
                              "debug: " + email + req.headers.username + em
                            );
                            let server = {};
                            server.name = req.body.name;
                            server.software = req.body.software;
                            server.version = req.body.version;
                            server.addons = req.body.addons;
                            server.accountId = account.accountId;
                            server.id = id;
                            server.productID = planId;
                            server.specialPlugins = [];
                            server.specialDatapacks = [];
                            if (!fs.existsSync("servers/" + id)) {
                              fs.mkdirSync("servers/" + id);
                            }
                            writeJSON("servers/" + id + "/server.json", server);
                            writeJSON("accounts/" + email + ".json", account);
                            console.log(req.body);
                          }
                          console.log(
                            "debug: " + email + req.headers.username + em
                          );
                          // refresh keys before the ftp rebuild — the new
                          // server needs a key for its ftp user
                          security.refreshKeys();
                          try {
                            ftp.startFtpServer();
                          } catch (e) {
                            console.log("error restarting ftp container " + e);
                          }
                          deferFirstRun(id, req.body);
                          res.status(202).json({
                            success: true,
                            msg: `Success: Server created. Press Start to boot it.`,
                            subscriptions: subs,
                            isCustomer: true,
                            cmds: req.body.cmd,
                          });
                        } else {
                          res.status(200).json({
                            success: false,
                            msg: `If you want another server, please make a new subscription.`,
                            subscriptions: subs,
                            isCustomer: true,
                          });
                        }
                      }
                    );
                  } else {
                    console.log("No customers found.");

                    res.status(200).json({
                      success: false,
                      msg: `You need to subscribe first.`,
                      subscriptions: 0,
                      isCustomer: false,
                    });
                  }
                }
              }
            );
          }
        } else {
          res.status(401).json({
            success: false,
            msg: `You don't own (ID: ${req.params.id}).`,
          });
        }
      } else {
        res.status(401).json({
          success: false,
          msg: `There's already a server using (ID: ${req.params.id}). Contact support if you think this is a mistake.`,
        });
      }
    } else {
      res.status(401).json({ success: false, msg: `Invalid credentials.` });
    }
  } catch (err) {
    console.log(err);
    res.status(500).send({ error: err });
  }
});


